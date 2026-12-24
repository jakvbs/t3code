import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { sandboxActive } from "../process/outerSandbox.ts";
import {
  logicalWorkspacePath,
  workspaceFilePath,
  workspaceHome,
} from "../process/sessionWorkspace.ts";

export function sessionRepositoryRoot(scope: { readonly threadId: string; readonly cwd: string }) {
  if (!sandboxActive()) return undefined;
  const home = workspaceHome(scope.threadId);
  const root = home + "/.repos";
  return scope.cwd === root || workspaceFilePath(home, logicalWorkspacePath(scope.cwd)) === root
    ? root
    : undefined;
}

// Only the manager's home alias is trusted. Workspace files, links and gitfiles can name
// other checkouts when followed by the server outside the session's mount namespace.
export const sessionRepositories = Effect.fn("CheckpointService.sessionRepositories")(function* (
  root: string,
  recorded?: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.lstat(root)).type !== "Directory") return [];
  const entries = yield* fs.readDirectoryEntries(root);
  const repositories = yield* Effect.forEach(
    entries.filter(
      ({ name, type }) =>
        type === "Directory" &&
        (recorded === undefined || recorded.has(root + "/" + name)) &&
        !name.startsWith(".t3-import-") &&
        /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,199}$/.test(name),
    ),
    Effect.fnUntraced(
      function* ({ name }) {
        const path = root + "/" + name;
        const git = path + "/.git";
        if (
          (yield* fs.lstat(git)).type !== "Directory" ||
          (yield* fs.lstat(git + "/HEAD")).type !== "File"
        )
          return [];
        return [{ name, path, repositoryPath: path }];
      },
      Effect.orElseSucceed(() => []),
    ),
    { concurrency: 6 },
  );
  return repositories.flat();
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
    const bytes = yield* log.readAlloc(65);
    if (Option.isNone(bytes)) return null;
    const old = /^([0-9a-f]{40}|[0-9a-f]{64}) /.exec(new TextDecoder().decode(bytes.value))?.[1];
    return old && !/^0+$/.test(old) ? old : null;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => null),
);
