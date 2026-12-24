import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxResources } from "@t3tools/contracts/resourceTelemetry";
import { useGT } from "gt-react";
import { useState } from "react";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

const percent = (value: number, total: number) => Math.min(100, Math.max(0, (value / total) * 100));

export function SandboxLoad({
  environmentId,
  data,
}: {
  readonly environmentId: EnvironmentId;
  readonly data: SandboxResources;
}) {
  const gt = useGT();
  const [view, setView] = useState<"session" | "sandbox" | "host">("session");
  const [busy, setBusy] = useState(false);
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canClose = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const stop = useAtomCommand(serverEnvironment.stopSessionProcesses);

  const toggle = useAtomCommand(serverEnvironment.setSessionPaused);
  const runAction = (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    return action().finally(() => setBusy(false));
  };
  const pause = () =>
    runAction(async () => {
      const result = await toggle({
        environmentId,
        input: { threadId: data.threadId, paused: !data.automationPaused },
      });
      if (result._tag !== "Success" || !result.value)
        toastManager.add({
          type: "error",
          title: gt`Could not update the session queue. Check the thread and try again.`,
        });
    });
  const session = view === "session";
  const host = view === "host" ? data.host : null;
  const sample = session ? data.session : data.sandbox;
  const cores = host?.cores ?? data.cores;
  const usage = host?.usedCores ?? sample.usedCores;
  const memory = host?.usedMemory ?? sample.memory;
  const limit = host?.memory ?? data.memoryLimit;
  const disk = host?.disk ?? data.host?.sandboxDisk;
  const used = host?.usedDisk ?? data.host?.sandboxUsedDisk;
  const io = data.session.ioBytesPerSecond;
  const labels = { session: gt`Session`, sandbox: gt`Sandbox`, host: gt`MacBook` };
  const count = data.processes.length;
  const canStop = canMaintain && canOperate && canClose;
  const close = () =>
    runAction(async () => {
      if (
        !(await ensureLocalApi().dialogs.confirm(
          gt`Pause automation and stop this session’s agent, terminals and background processes? Unsaved work may be lost.`,
          { variant: "destructive" },
        ))
      )
        return;
      const result = await stop({
        environmentId,
        input: { threadId: data.threadId, groups: data.groups },
      });
      if (result._tag === "Success" && !result.value)
        toastManager.add({
          type: "error",
          title: gt`Could not stop all processes. Check the latest list.`,
        });
    });
  return (
    <ThreadDetailsSection headingId="thread-details-machine-load-heading" title={gt`Machine load`}>
      <div className="mx-1 mb-1 grid grid-cols-3 gap-0.5 rounded-lg bg-muted/60 p-0.5">
        {(["session", "sandbox", "host"] as const).map((key) => (
          <Button
            key={key}
            variant={view === key ? "outline" : "ghost-muted"}
            size="xs"
            aria-pressed={view === key}
            onClick={() => setView(key)}
          >
            {labels[key]}
          </Button>
        ))}
      </div>
      {view === "host" && !host ? (
        <p
          role="status"
          className="px-2.5 py-2 text-xs text-muted-foreground"
        >{gt`MacBook metrics unavailable`}</p>
      ) : (
        <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs tabular-nums">
          <UsageRow
            label={gt`CPU`}
            muted
            tone={null}
            fill={usage === null ? null : percent(usage, cores)}
            value={
              usage === null
                ? gt`N/A`
                : session
                  ? gt`${{ value: formatFixed(usage, 2) }} cores`
                  : formatFixed(percent(usage, cores), 1) + "%"
            }
            tooltip={gt`Capacity of ${{ cores }} CPU cores`}
          />
          <UsageRow
            label={gt`Memory`}
            muted
            tone={null}
            fill={percent(memory, limit)}
            value={session ? formatBytes(memory) : formatBytes(memory) + " / " + formatBytes(limit)}
            tooltip={
              host
                ? gt`Physical memory in use`
                : gt`Memory charged to the group, excluding inactive file cache. Each process’s RSS includes shared pages and cannot be summed.`
            }
          />
          {session ? (
            <UsageRow
              label={gt`Disk I/O`}
              muted
              tone={null}
              fill={null}
              value={io === null ? gt`N/A` : formatBytes(io) + "/s"}
              tooltip={gt`Storage reads and writes per second`}
            />
          ) : (
            <UsageRow
              label={gt`Disk`}
              muted
              tone={null}
              fill={used === undefined || !disk ? null : percent(used, disk)}
              value={
                used === undefined || !disk
                  ? gt`N/A`
                  : formatBytes(used) + " / " + formatBytes(disk)
              }
              tooltip={host ? gt`MacBook storage` : gt`Space used against the sandbox disk quota`}
            />
          )}
        </div>
      )}
      {session && canMaintain && canOperate && data.automationPaused !== undefined ? (
        <div className="mx-2.5 mt-1 flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">
            {data.automationPaused ? gt`Queue paused` : gt`Automation`}
          </span>
          <Button
            size="xs"
            variant={data.automationPaused ? "outline" : "ghost-muted"}
            disabled={busy}
            onClick={() => void pause()}
            title={
              data.automationPaused
                ? gt`Allow delegation and resume queued work`
                : gt`Let current work finish. Hold new tasks and automatic replies.`
            }
          >
            {data.automationPaused ? gt`Resume` : gt`Pause`}
          </Button>
        </div>
      ) : null}
      {session &&
        (count === 0 ? (
          <p className="px-2.5 pt-1 text-xs text-muted-foreground">{gt`No active processes`}</p>
        ) : (
          <details className="mx-2.5 mt-1 border-t border-border/60 pt-1 text-xs">
            <summary className="cursor-pointer rounded-sm py-1 text-muted-foreground focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring">
              {count === 1 ? gt`1 process` : gt`${{ count }} processes`}
            </summary>
            <div className="grid grid-cols-[1fr_auto_auto] gap-x-2 gap-y-1 py-1 tabular-nums">
              <span className="text-muted-foreground">{gt`Process`}</span>
              <span className="text-right text-muted-foreground">PID</span>
              <span
                className="text-right text-muted-foreground"
                aria-label={gt`Resident memory, including shared pages`}
              >
                RSS
              </span>
              {data.processes.map((p) => (
                <div key={p.pid} className="col-span-3 grid grid-cols-subgrid">
                  <span className="truncate" aria-label={p.agent + " · " + p.name}>
                    {p.name}
                  </span>
                  <span className="text-right text-muted-foreground">{p.pid}</span>
                  <span className="text-right">
                    {p.rss === null ? gt`N/A` : formatBytes(p.rss)}
                  </span>
                </div>
              ))}
            </div>
            {canStop ? (
              <div className="mt-1 grid">
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() => void close()}
                >{gt`Stop session processes`}</Button>
              </div>
            ) : null}
          </details>
        ))}
    </ThreadDetailsSection>
  );
}
