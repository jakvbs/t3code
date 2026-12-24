import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { ownerHome, WorkspaceUnavailable } from "../process/workspaceControl.ts";
import { sandboxActive, scopeOwner } from "../process/outerSandbox.ts";
import {
  logicalWorkspacePath,
  workspaceFilePath,
  type PreparedWorkspace,
} from "../process/sessionWorkspace.ts";

export function sessionRepositoryRoot(scope: { readonly threadId: string; readonly cwd: string }) {
  if (!sandboxActive()) return undefined;
  const home = ownerHome(scopeOwner(scope.threadId));
  const root = home + "/.repos";
  return scope.cwd === root || workspaceFilePath(home, logicalWorkspacePath(scope.cwd)) === root
    ? root
    : undefined;
}

// Only the manager's home alias is trusted. Workspace files, links and gitfiles can name
// other checkouts when followed by the server outside the session's mount namespace.
export const sessionRepositoryStates = Effect.fn("CheckpointService.sessionRepositoryStates")(
  function* (workspace: PreparedWorkspace, recorded?: ReadonlySet<string>) {
    const root = workspace.home + "/.repos";
    const fs = yield* FileSystem.FileSystem;
    if ((yield* fs.lstat(root)).type !== "Directory") {
      return yield* new WorkspaceUnavailable({
        message: "Private workspace repository root unavailable",
      });
    }
    const names =
      recorded === undefined
        ? yield* fs.readDirectory(root)
        : [...recorded]
            .filter((path) => path.startsWith(root + "/"))
            .map((path) => path.slice(root.length + 1));
    const available = Effect.fnUntraced(
      function* (path: string) {
        const git = path + "/.git";
        return (
          (yield* fs.lstat(path)).type === "Directory" &&
          (yield* fs.lstat(git)).type === "Directory" &&
          (yield* fs.lstat(git + "/HEAD")).type === "File"
        );
      },
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.fail(cause),
      }),
    );
    return yield* Effect.forEach(
      names.filter(
        (name) =>
          name !== "." &&
          name !== ".." &&
          !name.startsWith(".t3-import-") &&
          /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,199}$/.test(name),
      ),
      Effect.fnUntraced(function* (name) {
        const path = root + "/" + name;
        return { name, path, available: yield* available(path) };
      }),
      { concurrency: 6 },
    );
  },
);

export const sessionRepositories = Effect.fn("CheckpointService.sessionRepositories")(function* (
  workspace: PreparedWorkspace,
) {
  const states = yield* sessionRepositoryStates(workspace);
  return states.flatMap(({ name, path, available }) =>
    available ? [{ name, path, repositoryPath: path }] : [],
  );
});

// t3-env open excludes .git/logs. The first local HEAD move records the imported commit
// even when the agent has already committed the turn's changes.
export const importedHead = Effect.fn("CheckpointService.importedHead")(
  function* (cwd: string) {
    const fs = yield* FileSystem.FileSystem;
    const logs = cwd + "/.git/logs";
    const head = logs + "/HEAD";
    const typeOf = (path: string) =>
      fs.lstat(path).pipe(
        Effect.map((info) => info.type),
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
        }),
      );
    const logsType = yield* typeOf(logs);
    if (logsType === undefined) return "HEAD";
    if (logsType !== "Directory") return null;
    const headType = yield* typeOf(head);
    if (headType === undefined) return "HEAD";
    if (headType !== "File") return null;
    const log = yield* fs.open(head);
    const bytes = yield* log.readAlloc(4096);
    if (Option.isNone(bytes)) return null;
    const first = new TextDecoder().decode(bytes.value).split("\n", 1)[0]!;
    const old = /^([0-9a-f]{40}|[0-9a-f]{64}) /.exec(first)?.[1];
    if (!old || !/^0+$/.test(old)) return old ?? null;
    // A clone records the starting commit as the new HEAD. A first local commit also
    // starts from zero, but belongs to the turn and must not become its baseline.
    const cloned = /^([0-9a-f]{40}|[0-9a-f]{64}) [^\t]*\tclone: /.exec(
      first.slice(old.length + 1),
    )?.[1];
    return cloned?.length === old.length && !/^0+$/.test(cloned) ? cloned : null;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => null),
);
