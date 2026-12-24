import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { deriveThreadPendingBackgroundTasks } from "@t3tools/client-runtime/state/thread-execution";
import {
  AuthEnvironmentMaintainScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import type { SandboxResources, SandboxJob } from "@t3tools/contracts/resourceTelemetry";
import { useGT } from "gt-react";
import { HistoryIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { ensureLocalApi } from "../../localApi";
import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import { useQuietThreadShell, useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { useThreadResourceSnapshot } from "./ThreadDetailsMachineLoad";
import { JobPorts } from "./JobPorts";
import { JobOutputDialog, JobUsage } from "./JobOutputDialog";
import { groupJobPorts, linkSandboxJob } from "./sandboxJobLink";

export interface JobRow {
  readonly job: SandboxJob;
  readonly label: string;
  readonly processes: SandboxResources["processes"];
  readonly ports: readonly DiscoveredLocalServer[];
  readonly command?: string | null;
  readonly background: boolean;
}
type Selection = { readonly id: string; readonly label: string };
export function ThreadJobsPanel({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const snapshot = useThreadResourceSnapshot(environmentId, threadId);
  const data = snapshot?.sandboxResources?.threadId === threadId ? snapshot.sandboxResources : null;
  const legacyPorts = useThreadDiscoveredPorts({ environmentId, threadId });
  const ports: ReadonlyArray<DiscoveredLocalServer> =
    data?.ports?.map(({ port, forwardPort, pid }) => ({
      host: "127.0.0.1",
      port,
      forwardPort,
      pid,
      url: "http://127.0.0.1:" + port,
      terminal: null,
      agent: { threadId },
      processName: data.processes.find((p) => p.pid === pid)?.name ?? null,
    })) ?? legacyPorts;
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canClose = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const canDiagnose = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const canReadThread = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canView = canRead && canDiagnose && canReadThread;
  const [busy, setBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selection, select] = useState<Selection | null>(null);
  const history = useEnvironmentQuery(
    historyOpen && canView && data
      ? serverEnvironment.sessionJobHistory({ environmentId, input: { threadId } })
      : null,
  );
  const stopJob = useAtomCommand(serverEnvironment.stopSessionJob);
  const jobs = data?.jobs ?? [];
  const ref = jobs.length ? scopeThreadRef(environmentId, threadId) : null;
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const shell = useQuietThreadShell(ref);
  const pending = deriveThreadPendingBackgroundTasks(projection, shell);
  const { byJob, other } = groupJobPorts(data?.processes ?? [], ports);
  const rows: JobRow[] = jobs
    .map((job) => {
      const processes = (data?.processes ?? [])
        .filter((p) => p.jobId === job.id)
        .sort((a, b) => a.pid - b.pid);
      const match = linkSandboxJob(threadId, job, jobs, projection?.turnItems ?? [], pending);
      const item = match?.item;
      const command = item?.type === "command_execution" ? commandDisplayText(item.input) : null;
      const process = processes.find((p) => p.name !== "bash" && p.name !== "sh") ?? processes[0];
      const label = (process?.name ?? job.agent) + " · " + (process?.pid ?? job.id.slice(0, 8));
      return {
        job,
        processes,
        command,
        label,
        background: !!match?.task,
        ports: byJob.get(job.id) ?? [],
      };
    })
    .sort((a, b) => (a.processes[0]?.pid ?? 0) - (b.processes[0]?.pid ?? 0));
  const finished =
    history.data?.recent.filter((j) => !jobs.some((active) => active.id === j.id)) ?? [];
  const stopOne = (id: string, label: string) => {
    if (busy) return;
    setBusy(true);
    const confirmAndStop = async () => {
      if (
        !(await ensureLocalApi().dialogs.confirm(
          gt`Force stop the job for ${{ label }} and all its processes? Other jobs in this session will keep running.`,
          { variant: "destructive" },
        ))
      )
        return;
      const result = await stopJob({ environmentId, input: { threadId, jobId: id } });
      if (result._tag === "Success" && !result.value)
        toastManager.add({
          type: "error",
          title: gt`Job changed or already ended. Refresh the list.`,
        });
    };
    return confirmAndStop().finally(() => setBusy(false));
  };
  if (!data && !ports.length && !selection) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-jobs-heading"
      title={gt`Jobs`}
      actions={
        <>
          {rows.length > 0 ? (
            <span className="px-1 text-xs tabular-nums text-muted-foreground">{rows.length}</span>
          ) : null}
          {canView && data ? (
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen(!historyOpen)}
            >
              <HistoryIcon aria-hidden className="size-3.5" />
              {gt`History`}
            </Button>
          ) : null}
        </>
      }
    >
      {rows.length === 0 && !other.length && !historyOpen ? (
        <p className="px-2.5 text-xs text-muted-foreground">{gt`No running jobs`}</p>
      ) : null}
      {rows.length ? (
        <div className="divide-y divide-border/60">
          {rows.map(({ job, label, command, background, processes, ports: jobPorts }) => (
            <div key={job.id} className="py-1">
              <div className="flex items-start gap-1">
                <button
                  type="button"
                  className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-start enabled:hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  disabled={!canView}
                  aria-label={gt`View output for ${{ label }}`}
                  onClick={() => select({ id: job.id, label })}
                >
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{label}</span>
                  </span>
                  {command ? (
                    <code className="block truncate text-xs text-muted-foreground">{command}</code>
                  ) : null}
                  {background ? (
                    <span className="text-xs text-muted-foreground">{gt`Background`}</span>
                  ) : null}
                  {processes.some((p) => p.waitingForStdin) ? (
                    <span className="text-xs text-destructive">{gt`Waiting for stdin`}</span>
                  ) : null}
                  <JobUsage job={job} />
                </button>
                {canMaintain && canOperate && canClose ? (
                  <Button
                    variant="destructive-outline"
                    size="xs"
                    className="me-1 mt-1"
                    aria-label={gt`Force stop job ${{ label }}`}
                    title={gt`Force stop this job and all its processes`}
                    disabled={busy}
                    onClick={() => void stopOne(job.id, label)}
                  >{gt`Stop`}</Button>
                ) : null}
              </div>
              {jobPorts.length ? (
                <JobPorts
                  environmentId={environmentId}
                  threadId={threadId}
                  servers={jobPorts}
                  managed
                />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {other.length ? (
        <JobPorts
          environmentId={environmentId}
          threadId={threadId}
          servers={other}
          managed={!!data && other.every((s) => !s.terminal)}
        />
      ) : null}
      {historyOpen && canView ? (
        <div className="mt-1 border-t border-border/60 pt-1.5">
          <div className="px-2.5 py-1 text-xs text-muted-foreground">
            {history.error
              ? gt`Could not load history`
              : history.data === null
                ? gt`Loading history…`
                : finished.length
                  ? gt`Recent output`
                  : gt`No saved output`}
          </div>
          {finished.map((j) => {
            const label = (j.name ?? j.agent) + " · " + j.pid;
            return (
              <button
                type="button"
                key={j.id}
                className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-start text-xs hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => select({ id: j.id, label })}
              >
                <span className="truncate">
                  <span className="block">{label}</span>
                  <span className="text-muted-foreground">
                    {new Date(j.started).toLocaleString()}
                  </span>
                </span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {formatBytes(j.total)}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {selection && canView ? (
        <JobOutputDialog
          key={selection.id}
          environmentId={environmentId}
          threadId={threadId}
          selection={selection}
          row={rows.find((row) => row.job.id === selection.id)}
          connected={!!data}
          onClose={() => select(null)}
        />
      ) : null}
    </ThreadDetailsSection>
  );
}
