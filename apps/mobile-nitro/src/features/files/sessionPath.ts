import type { ServerConfig } from "@t3tools/contracts/server";
import { isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

export function sessionPath(
  config: Pick<ServerConfig, "sessionWorkspaces" | "homeDirectory"> | null | undefined,
  result: AsyncResult.AsyncResult<string | null, unknown> | null,
  path: string | null,
  file = false,
): string | null {
  if (!path || !config) return null;
  if (!config.sessionWorkspaces) return path;
  const root = config.homeDirectory;
  const home = result?._tag === "Success" && !result.waiting ? result.value : null;
  if (!root || !home) return null;
  if (!isHostPath(path)) return file && !path.split("/").includes("..") ? path : null;
  if (workspaceRelativeFilePath(path, home) !== null) return path;
  const relative = workspaceRelativeFilePath(
    path.startsWith("~/") ? root + path.slice(1) : path,
    root,
  );
  return relative === null ? null : relative === "." ? home : home + "/" + relative;
}
