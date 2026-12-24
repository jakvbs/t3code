import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Switch } from "../ui/switch";

interface Target {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}
type Grant = { readonly enabled: boolean; readonly revision: string; readonly retryMs: number };

export function ThreadHostAccess(props: Target) {
  const primary = usePrimaryEnvironmentId();
  return primary === props.environmentId ? <HostAccess key={props.threadId} {...props} /> : null;
}

async function request(
  target: Target,
  change?: { enabled: boolean; expected: string },
): Promise<Grant> {
  const response = await fetch("/api/host-access", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-T3-Host": "1" },
    body: JSON.stringify({ ...target, ...change }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok && response.status !== 409 && response.status !== 429)
    throw new Error("Host Bridge unavailable");
  const result: unknown = await response.json();
  if (
    !result ||
    typeof result !== "object" ||
    !("enabled" in result) ||
    typeof result.enabled !== "boolean" ||
    !("revision" in result) ||
    typeof result.revision !== "string" ||
    !("retryMs" in result) ||
    typeof result.retryMs !== "number"
  )
    throw new Error("Invalid bridge state");
  return { enabled: result.enabled, revision: result.revision, retryMs: result.retryMs };
}

function HostAccess({ threadId, environmentId }: Target) {
  const gt = useGT();
  const [grant, setGrant] = useState<Grant | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const serial = useRef(0);
  const [seconds, setSeconds] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Match the bridge's monotonic cooldown even after suspending a tab.
  useEffect(() => {
    if (!grant?.retryMs) return;
    const until = performance.now() + grant.retryMs;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until - performance.now()) / 1000));
      setSeconds(left);
      if (!left) window.clearInterval(timer);
    }, 200);
    return () => window.clearInterval(timer);
  }, [grant]);
  const accept = useStableCallback((next: Grant) => {
    setSeconds(Math.ceil(next.retryMs / 1000));
    setGrant(next);
    setError(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Session Stop, reconnects and other browsers can revoke this external grant.
  useEffect(() => {
    if (busy) return;
    const refresh = async () => {
      if (document.hidden) return;
      const seq = ++serial.current;
      try {
        const next = await request({ threadId, environmentId });
        if (seq === serial.current) {
          accept(next);
        }
      } catch {
        if (seq === serial.current) setError(true);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      serial.current++;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [threadId, environmentId, busy, accept]);
  async function toggle(enabled: boolean) {
    if (!grant || busy || (enabled && seconds > 0)) return;
    serial.current++;
    setBusy(true);
    try {
      accept(await request({ threadId, environmentId }, { enabled, expected: grant.revision }));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <label className="flex items-center justify-between gap-2 px-3 py-2 text-sm text-muted-foreground">
      <SharedTooltipTrigger
        render={<span />}
        label={gt`Allow this session to run commands as your macOS user. Turning access off blocks new commands. Detached processes may survive.`}
      >{gt`Host access`}</SharedTooltipTrigger>
      <span className="flex items-center gap-2">
        <span
          className={grant?.enabled || error ? "text-warning text-xs" : "text-xs tabular-nums"}
          aria-live="polite"
        >
          {error
            ? gt`Unavailable`
            : busy || !grant
              ? "…"
              : grant.enabled
                ? gt`On`
                : seconds > 0
                  ? gt`Off · ${seconds}s`
                  : gt`Off`}
        </span>
        <Switch
          size="sm"
          checked={grant?.enabled ?? false}
          aria-label={gt`Host access`}
          disabled={busy || !grant || ((error || seconds > 0) && !grant.enabled)}
          onCheckedChange={(value) => void toggle(value)}
        />
      </span>
    </label>
  );
}
