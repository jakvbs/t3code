import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { SandboxJob } from "@t3tools/contracts/resourceTelemetry";

type Command = {
  readonly id: string;
  readonly type: string;
  readonly runId?: string | null;
  readonly nativeItemRef?: { readonly nativeId: string | null; readonly strength: string } | null;
};
type Job = Pick<SandboxJob, "id" | "callId">;

// Native ids are metadata. Ambiguous, missing, or foreign matches never arm a group stop.
export function linkSandboxJob<T extends Command>(
  threadId: string,
  job: Job,
  jobs: readonly Job[],
  items: readonly T[],
  tasks: readonly OrchestrationV2PendingBackgroundTask[],
) {
  const id = job.callId;
  if (!id || jobs.some((other) => other.id !== job.id && other.callId === id)) return null;
  const origins = items.filter(
    (item) => item.type === "command_execution" && item.nativeItemRef?.nativeId === id,
  );
  const item = origins.length === 1 ? origins[0] : undefined;
  if (item?.nativeItemRef?.strength !== "strong") return null;
  const matching = tasks.filter(
    (task) =>
      (task.kind === "command" || task.kind === "monitor" || task.kind === "background_task") &&
      (!task.sourceThreadId || task.sourceThreadId === threadId) &&
      (!task.runId || task.runId === item.runId) &&
      (!task.itemId || task.itemId === item.id) &&
      (task.nativeItemId
        ? task.nativeItemId === id
        : task.taskId === id || task.itemId === item.id),
  );
  const task = matching.length === 1 ? matching[0] : undefined;
  return { item, task };
}

/** One cgroup can hold multiple listeners and multiple descendants. Never infer ownership from a command name. */
export function groupJobPorts<T extends { readonly pid: number | null }>(
  processes: readonly { readonly pid: number; readonly jobId?: string }[],
  ports: readonly T[],
) {
  const jobs = new Map(processes.map((p) => [p.pid, p.jobId]));
  const byJob = new Map<string, T[]>();
  const other: T[] = [];
  for (const port of ports) {
    const job = port.pid === null ? undefined : jobs.get(port.pid);
    if (!job) {
      other.push(port);
      continue;
    }
    const group = byJob.get(job) ?? [];
    group.push(port);
    byJob.set(job, group);
  }
  return { byJob, other };
}
