import type { ScopedThreadRef } from "@t3tools/contracts/environment";

export function postHostAccess(
  { environmentId, threadId }: ScopedThreadRef,
  action?: { enabled: boolean; expected: string } | { action: "openEdge"; url: string },
) {
  return fetch("/api/host-access", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-T3-Host": "1" },
    body: JSON.stringify({ environmentId, threadId, ...action }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(action && "action" in action ? 30000 : 8000),
  });
}
