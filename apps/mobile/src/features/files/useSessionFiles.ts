import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { resolveSessionFiles } from "./filePath";

export function useSessionFiles(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  cwd: string | null,
  path: string | null = null,
) {
  const config = useAtomValue(serverEnvironment.configValueAtom(threadId ? environmentId : null));
  const session = useEnvironmentQuery(
    config?.sessionWorkspaces && environmentId && threadId
      ? serverEnvironment.sessionHome({ environmentId, input: { threadId } })
      : null,
  );
  if (threadId === null) return { cwd, relativePath: path, pending: false, privateHome: false };
  return {
    ...resolveSessionFiles(cwd, path, config, session.successResult?.value ?? null),
    pending: config === null || session.isPending,
  };
}
