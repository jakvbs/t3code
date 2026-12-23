import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

// The server, not a path in the agent's message, selects a session home.
// Keep project metadata and paths sent to the provider in Linux coordinates.
export function useSessionPath(thread: ScopedThreadRef | null) {
  const config = useAtomValue(serverEnvironment.configValueAtom(thread?.environmentId ?? null));
  const privateHome = config?.sessionWorkspaces === true;
  const sessionHome = useEnvironmentQuery(
    privateHome && thread
      ? serverEnvironment.sessionHome({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
  );
  const root = config?.homeDirectory;
  const home = sessionHome.data;
  return (path?: string | null): string | undefined => {
    if (!path) return undefined;
    if (!privateHome) return path;
    // Do not fall back to the appliance while loading or after a transfer.
    if (!root || !home) return undefined;
    if (path === home || path.startsWith(home + "/")) return path;
    return path === root || path.startsWith(root + "/")
      ? home + path.slice(root.length)
      : undefined;
  };
}
