import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { withCodexForkHistory } from "./CodexForkHistory.ts";

const nativeThreadId = "01a2a784-652e-7692-9e29-90c05bd2f330";
const parentId = "01a2a783-6148-7a33-abbd-1a263b17afb2";
const lastTurnId = "01a2a784-6534-70a3-a823-c539c123c929";
const name = (id: string) => `rollout-2026-12-24T11-06-41-${id}.jsonl`;
const row = (ordinal: number, type: string, payload: object) =>
  JSON.stringify({ ordinal, type, payload }) + "\n";
const complete = (ordinal: number, turn_id: string) =>
  row(ordinal, "event_msg", { type: "task_complete", turn_id });

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const sourceHome = root + "/source";
  const targetHome = root + "/target";
  const day = root + "/volume/.codex/sessions/2026/12/24";
  const sessions = targetHome + "/.codex/sessions";
  yield* fs.makeDirectory(day, { recursive: true });
  yield* fs.symlink(root + "/volume", sourceHome);
  yield* fs.makeDirectory(sessions, { recursive: true });
  const source = day + "/" + name(nativeThreadId);
  const target = sessions + "/t3-forks/" + name(nativeThreadId);
  const prefix = row(0, "session_meta", { id: nativeThreadId }) + complete(1, lastTurnId);
  yield* fs.writeFileString(source, prefix + complete(2, "later"));
  return {
    fs,
    source,
    target,
    prefix,
    sessions,
    input: { sourceHome, targetHome, nativeThreadId, lastTurnId },
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("Codex workspace forks", () => {
  it.effect("keeps only the selected turn prefix and its paginated ancestry after the fork", () =>
    Effect.gen(function* () {
      const { fs, source, target, sessions, input } = yield* fixture;
      const base = row(0, "session_meta", { id: parentId }) + complete(1, "wcześniej");
      const history = input.sourceHome + "/.codex/sessions/t3-forks";
      yield* fs.makeDirectory(history);
      yield* fs.writeFileString(history + "/" + name(parentId), base + complete(2, "unrelated"));
      const prefix =
        row(2, "session_meta", {
          id: nativeThreadId,
          forked_from_id: parentId,
          history_base: {
            thread_id: parentId,
            end_ordinal_exclusive: 2,
            end_byte_offset: Buffer.byteLength(base),
          },
        }) + complete(3, lastTurnId);
      yield* fs.writeFileString(source, prefix + complete(4, "later"));
      yield* fs.writeFileString(input.sourceHome + "/.codex/auth.json", "private");
      const visible = yield* withCodexForkHistory(input, fs.readFileString(target));
      assert.equal(visible, prefix);
      assert.equal(yield* fs.readFileString(target), prefix);
      assert.equal(yield* fs.readFileString(sessions + "/t3-forks/" + name(parentId)), base);
      assert.deepEqual(yield* fs.readDirectory(input.targetHome + "/.codex"), ["sessions"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cleans up a rejected fork and never replaces an existing rollout", () =>
    Effect.gen(function* () {
      const { fs, target, input } = yield* fixture;
      assert.equal(
        yield* Effect.flip(withCodexForkHistory(input, Effect.fail("rejected"))),
        "rejected",
      );
      assert.isFalse(yield* fs.exists(target));
      yield* fs.writeFileString(target, "keep");
      yield* Effect.flip(withCodexForkHistory(input, Effect.void));
      assert.equal(yield* fs.readFileString(target), "keep");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a missing boundary, mismatched source and symlinks below either home", () =>
    Effect.gen(function* () {
      const { fs, input, source, target, sessions, prefix } = yield* fixture;
      yield* Effect.flip(withCodexForkHistory({ ...input, lastTurnId: "absent" }, Effect.void));
      yield* fs.writeFileString(source, prefix.replace(nativeThreadId, parentId));
      yield* Effect.flip(withCodexForkHistory(input, Effect.void));
      yield* fs.writeFileString(source, prefix);
      yield* fs.remove(sessions + "/t3-forks");
      yield* fs.symlink(input.targetHome, sessions + "/t3-forks");
      yield* Effect.flip(withCodexForkHistory(input, Effect.void));
      assert.isFalse(yield* fs.exists(target));
      yield* fs.remove(sessions + "/t3-forks");
      yield* fs.rename(source, source + ".real");
      yield* fs.symlink(source + ".real", source);
      yield* Effect.flip(withCodexForkHistory(input, Effect.void));
      assert.isFalse(yield* fs.exists(target));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
