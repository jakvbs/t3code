import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { parseUrl } from "@t3tools/shared/url";
import { getMessages, msg } from "gt-react";
import type { MouseEvent } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { postHostAccess } from "~/lib/hostAccess";
import { readPrimaryEnvironmentId } from "~/state/environments";

export function sessionEdgeClick(event: MouseEvent, threadRef: ScopedThreadRef, url: string) {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.defaultPrevented
  )
    return;
  const parsed = parseUrl(url);
  if (
    parsed?.protocol !== "http:" ||
    !isLoopbackHost(parsed.hostname) ||
    threadRef.environmentId !== readPrimaryEnvironmentId()
  )
    return;

  // Cancel the anchor before awaiting the bridge. Only an unsupported session falls through.
  event.preventDefault();
  event.stopPropagation();
  return openSessionEdge(threadRef, url);
}

async function openSessionEdge(threadRef: ScopedThreadRef, url: string) {
  try {
    const response = await postHostAccess(threadRef);
    if (!response.ok) return false;
    const state: unknown = await response.json();
    if (
      !state ||
      typeof state !== "object" ||
      !("edgePreview" in state) ||
      state.edgePreview !== true
    )
      return false;
  } catch {
    // Ordinary T3 servers do not have a host bridge.
    return false;
  }

  try {
    const response = await postHostAccess(threadRef, { action: "openEdge", url });
    const result: unknown = await response.json().catch(() => null);
    if (result && typeof result === "object") {
      if (response.status === 200 && "opened" in result && result.opened === true) return true;
      if ("error" in result && typeof result.error === "string") throw new Error(result.error);
      if ("message" in result && typeof result.message === "string")
        throw new Error(result.message);
    }
    throw new Error(
      response.ok
        ? (await getMessages())(msg("Link opening is unavailable."))
        : `HTTP ${response.status}`,
    );
  } catch (error) {
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg`Could not open in ${{ editor: "Agent Edge" }}`),
        description: error instanceof Error ? error.message : String(error),
      }),
    );
    // The Mac's own localhost may belong to a different app.
    return true;
  }
}
