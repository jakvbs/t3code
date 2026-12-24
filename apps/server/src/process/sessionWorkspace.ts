// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous scope id created with the launch spec.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Trusted short volume owner record for fully resolved paths.
import * as NodeFS from "node:fs";
import * as Deferred from "effect/Deferred";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { scopeOwner, sandboxActive } from "./outerSandbox.ts";
import { ownerHome, workspaceCommand, WorkspaceUnavailable } from "./workspaceControl.ts";

export const sessionProjectRoot = Effect.gen(function* () {
  if (!sandboxActive()) return undefined;
  return (yield* HostProcess.HomeDirectory) + "/.repos";
});

const identifier = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
// A caller with only a path and an ID has no proof the manager restored that volume.
const prepared = Symbol("PreparedWorkspace");
const decodeMount = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: identifier,
      owner: identifier,
      image: Schema.NonEmptyString,
      parent: Schema.NullOr(identifier),
      created: Schema.Int,
    }),
  ),
);

const mount = Effect.fn("SessionWorkspace.mount")(function* (
  request: {
    readonly op: "prepare" | "restore";
    readonly owner: string;
  } & Record<string, string>,
) {
  const reply = yield* workspaceCommand(request);
  const row = yield* decodeMount(reply).pipe(
    Effect.mapError(
      (cause) => new WorkspaceUnavailable({ message: "Invalid workspace response", cause }),
    ),
  );
  if (row.owner !== request.owner) {
    return yield* new WorkspaceUnavailable({ message: "Workspace owner mismatch" });
  }
  return { [prepared]: true, owner: row.owner, id: row.id, home: ownerHome(row.owner) } as const;
});

export type PreparedWorkspace = Effect.Success<ReturnType<typeof mount>>;

// The manager owns the mount lifetime. Share only overlapping reads, independently of
// each reader's cancellation. A run assignment must always reach the manager itself.
const restoring = new Map<string, Deferred.Deferred<PreparedWorkspace, WorkspaceUnavailable>>();
const restoreOwner = (owner: string) =>
  Effect.suspend(() => {
    const current = restoring.get(owner);
    if (current) return Effect.succeed(current);
    const pending = Deferred.makeUnsafe<PreparedWorkspace, WorkspaceUnavailable>();
    restoring.set(owner, pending);
    return mount({ op: "restore", owner }).pipe(
      Effect.ensuring(Effect.sync(() => restoring.delete(owner))),
      Deferred.into(pending),
      Effect.forkDetach,
      Effect.as(pending),
    );
  }).pipe(Effect.uninterruptible, Effect.flatMap(Deferred.await));

export const restoreWorkspace = (threadId: string) => restoreOwner(scopeOwner(threadId));

export const prepareWorkspace = (
  threadId: string,
  parentThreadId?: string | null,
  predecessor?: string,
  runId?: string,
  cwd?: string,
) =>
  sandboxActive()
    ? mount({
        op: "prepare",
        ...(cwd ? { cwd } : {}),
        ...(runId ? { revision: scopeOwner(runId) } : {}),
        owner: scopeOwner(threadId),
        ...(parentThreadId && parentThreadId !== threadId
          ? { parent: scopeOwner(parentThreadId) }
          : {}),
        ...(predecessor ? { predecessor: scopeOwner(predecessor) } : {}),
      })
    : Effect.undefined;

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

function viewOwner(match: RegExpExecArray) {
  const owner = match[2] ?? NodeFS.readFileSync(match[1] + "/owner", "utf8");
  if (!/^[a-f0-9]{32}$/.test(owner)) throw new Error("Unowned workspace");
  return owner;
}

// Some RPCs carry an existing path, not a thread id. Only the manager's aliases can
// request a remount. Logical provider paths are prepared by enter.py.
export const restoreWorkspacePath = Effect.fn("SessionWorkspace.restorePath")(function* (
  path: string,
  threadId?: string,
) {
  if (!sandboxActive()) return;
  const match =
    view.exec(path) ?? /^(\/run\/t3-workspaces\/([a-f0-9]{32}))\/(?:tmp|data)(?=\/|$)/.exec(path);
  if (!match) return;
  const owner = yield* Effect.try({
    try: () => viewOwner(match),
    catch: (cause) =>
      new WorkspaceUnavailable({ message: "Cannot resolve workspace owner", cause }),
  });
  if (threadId !== undefined && owner !== scopeOwner(threadId)) {
    return yield* new WorkspaceUnavailable({ message: "Workspace owner mismatch" });
  }
  const workspace = yield* restoreOwner(owner);
  if (match[3] && match[3] !== workspace.id) {
    return yield* new WorkspaceUnavailable({ message: "Workspace volume mismatch" });
  }
});

export function sessionVcsLaunch(cwd: string, command: string, args: readonly string[]) {
  const match = view.exec(cwd);
  if (!match || !sandboxActive()) return undefined;
  const owner = viewOwner(match);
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
