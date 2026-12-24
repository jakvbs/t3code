// oxlint-disable effecttsgo/node-builtin-import -- The peer credentials of this Unix socket bind the server to the Linux relay.
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeCrypto from "node:crypto";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";

const owners = new Map<string, string>();
const enabled = new Set<string>();
let channel: NodeNet.Socket | undefined;
export function registerHostScope(unit: string, threadId: string) {
  owners.set(unit, threadId);
}
export function forgetHostScope(unit: string) {
  owners.delete(unit);
}
export function revokeHost(threadId: string) {
  enabled.delete(threadId);
  channel?.write(JSON.stringify({ type: "revoke", threadId }) + "\n");
}
function accessNote(on: boolean) {
  return on
    ? "[T3 environment] Host access ON for this session. Commands still run in Linux. Use host exec -- PROGRAM [ARG ...] only for requested macOS work. Check host status before use."
    : "[T3 environment] Host access OFF. Continue in Linux. host status reports current access.";
}
export function hostPrompt(threadId: string, text: string) {
  if (!text || channel?.readyState !== "open") return text;
  return [
    text + "\n",
    accessNote(enabled.has(threadId)),
    "Your Linux files, ports, services and /tmp are private. t3-env repos lists Linux checkouts independently of Host access. t3-env open NAME imports a filtered private copy. Changes stay private. Use t3-env start for Postgres and Redis, t3-env test -- COMMAND for offline verification, and t3-env --help for sharing or integrating changes.",
  ].join("\n");
}
const Input = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("check"), id: Schema.String, unit: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("set"),
      id: Schema.String,
      threadId: ThreadId,
      enabled: Schema.Boolean,
    }),
  ]),
);
const decode = Schema.decodeUnknownOption(Input);
export const hostBridgeLayer = (
  orchestrator: Pick<OrchestratorV2Shape, "getThreadShell" | "dispatch">,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const run = Effect.runForkWith(yield* Effect.context<never>());
      let closed = false;

      const connect = () => {
        if (closed) return;
        const socket = NodeNet.createConnection("/run/t3-bridge/bridge.sock");
        channel = socket;
        const send = (data: unknown) => {
          if (channel === socket && !socket.destroyed) socket.write(JSON.stringify(data) + "\n");
        };
        const last = new Map<string, string>();
        socket.on("error", () => socket.destroy());
        socket.on("close", () => {
          if (channel === socket) channel = undefined;
          enabled.clear();
          if (!closed) run(Effect.delay(Effect.sync(connect), "1500 millis"));
        });
        const lines = NodeReadline.createInterface({ input: socket });
        lines.on("error", () => socket.destroy());
        lines.on("line", (line) => {
          const parsed = decode(line);
          if (parsed._tag === "None") return;
          const request = parsed.value;
          if (request.type === "check") {
            const threadId = owners.get(request.unit);
            send({ type: "authorized", id: request.id, threadId: threadId ?? null });
            return;
          }
          const { id, threadId, enabled: on } = request;
          last.set(threadId, id);
          if (!on) enabled.delete(threadId);
          run(
            Effect.gen(function* () {
              const thread = yield* orchestrator.getThreadShell(threadId);
              if (
                channel !== socket ||
                last.get(threadId) !== id ||
                !thread ||
                thread.archivedAt ||
                thread.deletedAt
              ) {
                send({ type: "state", id, accepted: false });
                return;
              }
              if (on) enabled.add(threadId);
              send({ type: "state", id, accepted: true });
              if (
                !thread.activeRunId ||
                thread.status !== "running" ||
                thread.latestRunStopRequested
              )
                return;
              const key = "host-access:" + NodeCrypto.randomUUID();
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(key),
                threadId,
                messageId: MessageId.make("message:" + key),
                createdBy: "agent",
                creationSource: "server",
                text: accessNote(on),
                attachments: [],
                notification: {
                  source: { kind: "system" },
                  sourceRunId: thread.activeRunId,
                  summary: on ? "Host access ON" : "Host access OFF",
                  outcome: "updated",
                },
                dispatchMode: { type: "queue_after_active" },
              });
            }).pipe(
              Effect.catch((err) =>
                Effect.logWarning("Host access notification could not be delivered", {
                  error: err._tag,
                }).pipe(
                  Effect.tap(() => Effect.sync(() => send({ type: "state", id, accepted: false }))),
                ),
              ),
            ),
          );
        });
      };
      connect();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed = true;

          channel?.destroy();
          channel = undefined;
          enabled.clear();
          owners.clear();
        }),
      );
    }),
  );
