// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous scope id created with the launch spec.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Trusted short volume owner record for fully resolved paths.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { scopeOwner, sandboxActive } from "./outerSandbox.ts";

export const sessionProjectRoot = Effect.gen(function* () {
  if (!sandboxActive()) return undefined;
  return (yield* HostProcess.HomeDirectory) + "/.repos";
});

class WorkspaceUnavailable extends Schema.TaggedError<WorkspaceUnavailable>()(
  "WorkspaceUnavailable",
  { message: Schema.String, cause: Schema.optional(Schema.Unknown) },
) {}
const isWorkspaceUnavailable = Schema.is(WorkspaceUnavailable);
const directory = "/run/t3-workspaces";
const Reply = Schema.Struct({ error: Schema.optional(Schema.String) });
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

const workspaceCommand = (input: Record<string, string>) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const connection = NodeNet.createConnection({ path: directory + "/control.sock", signal });
        let result = "";
        connection.on("error", reject);
        connection.setTimeout(250000, () =>
          connection.destroy(new WorkspaceUnavailable({ message: "Workspace manager timed out" })),
        );
        connection.on("data", (chunk: Buffer) => {
          result += chunk.toString();
          if (result.length > 65536)
            connection.destroy(new WorkspaceUnavailable({ message: "Invalid workspace response" }));
        });
        connection.on("end", () => {
          try {
            const value = decode(result);
            if (value.error) reject(new WorkspaceUnavailable({ message: value.error }));
            else resolve(result);
          } catch (error) {
            reject(error);
          }
        });
        connection.end(JSON.stringify(input) + "\n");
      }),
    catch: (cause) =>
      isWorkspaceUnavailable(cause)
        ? cause
        : new WorkspaceUnavailable({ message: "Linux workspace not available", cause }),
  });

export const prepareWorkspace = (
  threadId: string,
  parentThreadId?: string | null,
  predecessor?: string,
  runId?: string,
  cwd?: string,
) =>
  sandboxActive()
    ? workspaceCommand({
        op: "prepare",
        ...(cwd ? { cwd } : {}),
        ...(runId ? { revision: scopeOwner(runId) } : {}),
        owner: scopeOwner(threadId),
        ...(parentThreadId && parentThreadId !== threadId
          ? { parent: scopeOwner(parentThreadId) }
          : {}),
        ...(predecessor ? { predecessor: scopeOwner(predecessor) } : {}),
      }).pipe(Effect.asVoid)
    : Effect.void;

export const workspaceHome = (threadId: string) => directory + "/" + scopeOwner(threadId) + "/home";
export const jobOutputDirectory = (threadId: string) =>
  "/var/lib/t3-workspaces/output/" + scopeOwner(threadId);

const port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const decodePorts = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ports: Schema.Array(Schema.Struct({ pid: Schema.Int, port, forwardPort: port })),
    }),
  ),
);
const decodeProxy = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ port })));

export const workspacePorts = (
  threadId: string,
): Effect.Effect<ReturnType<typeof decodePorts>["ports"] | undefined> =>
  sandboxActive()
    ? workspaceCommand({ op: "ports", owner: scopeOwner(threadId) }).pipe(
        Effect.map((s) => decodePorts(s).ports),
        Effect.orElseSucceed(() => []),
      )
    : Effect.undefined;

export const browserProxy = (threadId: string) =>
  sandboxActive()
    ? workspaceCommand({ op: "browser", owner: scopeOwner(threadId) }).pipe(
        Effect.map((value) => decodeProxy(value).port),
      )
    : Effect.undefined;

// Git reads repo-controlled config, filters and hooks. Run it in the same
// private root as its author. Resolving a worktree's absolute .git link in
// the appliance would otherwise update a different checkout.
const view =
  /^(\/run\/t3-workspaces\/([a-f0-9]{32})|\/var\/lib\/t3-workspaces\/work\/([a-f0-9]{32}))\/home(?=\/|$)/;
export function sessionFilePath(cwd: string, absolute: string) {
  const match = view.exec(cwd);
  if (!match) return absolute;
  return workspaceFilePath(match[0], absolute, !!match[2]);
}

export function workspaceFilePath(home: string, absolute: string, includeTmp = true) {
  const base = home.slice(0, -"/home".length);
  if (absolute === "/Users/jakub" || absolute.startsWith("/Users/jakub/"))
    return home + absolute.slice("/Users/jakub".length);
  if (includeTmp && absolute.startsWith("/tmp/")) return base + absolute;
  if (absolute.startsWith("/var/lib/t3-data/")) {
    return base + "/data" + absolute.slice("/var/lib/t3-data".length);
  }
  return absolute;
}

export function logicalWorkspacePath(realPath: string) {
  return realPath.replace(view, "/Users/jakub");
}

// enter.py exposes both manager-owned home aliases verbatim, but mounts a separate /tmp.
export function sessionVcsHome(cwd: string) {
  return sandboxActive() ? view.exec(cwd)?.[0] : undefined;
}

export function sessionVcsLaunch(cwd: string, command: string, args: readonly string[]) {
  const match = view.exec(cwd);
  if (!match || !sandboxActive()) return undefined;
  const owner = match[2] ?? NodeFS.readFileSync(match[1] + "/owner", "utf8");
  if (!/^[a-f0-9]{32}$/.test(owner)) throw new Error("Unowned workspace");
  const unit = "t3code-vcs-owner" + owner + "-" + NodeCrypto.randomUUID().slice(0, 8) + ".scope";
  return {
    command: "/usr/bin/systemd-run",
    cwd: "/Users/jakub",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--property=Delegate=yes",
      "--property=BindsTo=t3-work.service",
      "--property=TimeoutStopSec=1s",
      "--slice=app-t3code-agents-" + owner.slice(0, 12) + ".slice",
      "--unit=" + unit,
      "--",
      "/usr/bin/python3",
      "-I",
      "/opt/t3/workspaces/enter.py",
      "--vcs",
      cwd,
      command === "git" ? "/usr/bin/git" : command,
      ...args,
    ],
    // Only path discovery returns appliance-facing paths. Never rewrite a
    // file's contents, an arbitrary diff or a user's commit message.
    paths: (stdout: string) =>
      command === "git" && args.includes("rev-parse")
        ? stdout.replace(/^\/Users\/jakub(?=\/|$)/gm, match[0])
        : stdout,
  };
}
