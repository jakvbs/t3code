import { workspacePorts } from "../process/sessionWorkspace.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { MacHostSample, type SandboxResources } from "@t3tools/contracts/resourceTelemetry";
import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { scopeOwner } from "../process/outerSandbox.ts";

type Location = { readonly path: string; readonly agent: string; readonly jobId?: string };
type Job = {
  readonly id: string;
  readonly agent: string;
  readonly callId: string | null;
  readonly path: string;
  readonly inode: bigint;
};
const jobPattern = /^job\.([a-zA-Z0-9_:.-]{1,140})\.[a-zA-Z0-9]{12}$/;
const root = "/sys/fs/cgroup";
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(MacHostSample));
const finite = (n: string | undefined) => (n && /^\d+$/.test(n.trim()) ? Number(n) : 0);
const counter = (s: string, key: string) =>
  finite(
    s
      .split("\n")
      .find((l) => l.startsWith(key + " "))
      ?.split(" ")[1],
  );

type Counters = { readonly cpu: number; readonly memory: number; readonly io: number | null };
const zero = { cpu: 0, memory: 0, io: 0 };
const add = (a: Counters, b: Counters) => ({
  cpu: a.cpu + b.cpu,
  memory: a.memory + b.memory,
  io: a.io === null || b.io === null ? null : a.io + b.io,
});

export function makeSandboxResources(fs: FileSystem.FileSystem, scope: AgentScopeShape) {
  const previous = new Map<string, { time: number; value: Counters }>();
  const load = (key: string, time: number, value: Counters) => {
    const prior = previous.get(key);
    if (!prior || time - prior.time >= 500) previous.set(key, { time, value });
    if (previous.size > 128) previous.delete(previous.keys().next().value ?? "");
    const elapsed = prior ? time - prior.time : 0;
    const valid = prior && elapsed > 0 && elapsed < 30_000;
    return {
      memory: value.memory,
      usedCores:
        valid && value.cpu >= prior.value.cpu
          ? (value.cpu - prior.value.cpu) / (elapsed * 1000)
          : null,
      ioBytesPerSecond:
        valid && value.io !== null && prior.value.io !== null && value.io >= prior.value.io
          ? Math.round(((value.io - prior.value.io) * 1000) / elapsed)
          : null,
    };
  };
  const file = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  const owned = Effect.fn("SandboxResources.owned")(function* (threadId: ThreadId) {
    const owner = scopeOwner(threadId);
    const groups = yield* scope.controlGroups;
    const matches = new RegExp("-owner" + owner + "-[0-9a-f]{8}\\.scope$");
    return (groups?.scopes ?? [])
      .filter((group) => matches.test(group.path))
      .map((g) => ({
        path: root + g.path,
        unit: g.path.slice(g.path.lastIndexOf("/") + 1),
        agent: g.agent,
      }))
      .sort((a, b) => a.unit.localeCompare(b.unit));
  });
  const counters = Effect.fn("SandboxResources.counters")(function* (path: string) {
    const [cpu, mem, stats, io] = yield* Effect.forEach(
      ["cpu.stat", "memory.current", "memory.stat", "io.stat"],
      (f) => fs.readFileString(path + "/" + f).pipe(Effect.orElseSucceed(() => undefined)),
      { concurrency: 4 },
    );
    return {
      cpu: counter(cpu ?? "", "usage_usec"),
      memory: Math.max(0, finite(mem) - counter(stats ?? "", "inactive_file")),
      io:
        io === undefined
          ? null
          : [...io.matchAll(/\b[rw]bytes=(\d+)/g)].reduce((sum, m) => sum + finite(m[1]), 0),
    };
  });
  const directories = (path: string) =>
    fs.readDirectoryEntries(path).pipe(
      Effect.map((entries) => entries.filter((e) => e.type === "Directory").map((e) => e.name)),
      Effect.orElseSucceed(() => [] as string[]),
    );
  // Read only kernel-owned cgroupfs paths. A provider ID is display metadata, never a selector.
  const scan = Effect.fn("SandboxResources.scan")(function* (group: Location) {
    const jobs: Job[] = [];
    const locations: Location[] = [group];
    for (let i = 0; i < locations.length; i++) {
      const here = locations[i]!;
      const names = yield* directories(here.path);
      for (const name of names) {
        const path = here.path + "/" + name;
        const match = i === 0 ? jobPattern.exec(name) : null;
        let jobId = here.jobId;
        if (match) {
          const events = yield* file(path + "/cgroup.events");
          if (!/^populated 1$/m.test(events)) {
            // Kernfs refuses rmdir for populated groups. Never remove recursively.
            if (/^populated 0$/m.test(events)) yield* fs.remove(path).pipe(Effect.ignore);
            continue;
          }
          const inode = yield* fs.stat(path + "/cgroup.kill").pipe(
            Effect.map((info) => Option.getOrUndefined(info.ino)),
            Effect.orElseSucceed(() => undefined),
          );
          if (inode !== undefined) {
            jobId = scopeOwner(path + "#" + String(inode));
            jobs.push({
              path,
              agent: group.agent,
              id: jobId,
              callId: match[1] === "_" ? null : match[1]!,
              inode,
            });
          }
        }
        locations.push({ path, agent: group.agent, ...(jobId ? { jobId } : {}) });
      }
    }
    return { jobs, locations };
  });
  const list = Effect.fn("SandboxResources.processes")(function* (group: Location) {
    const pids = (yield* file(group.path + "/cgroup.procs"))
      .trim()
      .split("\n")
      .filter((pid) => /^[1-9]\d*$/.test(pid));
    return yield* Effect.forEach(
      pids,
      (pid) =>
        Effect.gen(function* () {
          const status = yield* file("/proc/" + pid + "/status");
          const name = /^Name:\s*(.+)$/m.exec(status)?.[1]?.trim();
          const kb = /^VmRSS:\s*(\d+)/m.exec(status)?.[1];
          if (
            !name ||
            name === "t3-log" ||
            (yield* file("/proc/" + pid + "/cgroup")).trim() !==
              "0::" + group.path.slice(root.length)
          )
            return [];
          // Linux read(0, ...) on arm64 and amd64. Ignore ordinary polling and
          // unblockable providers and terminals outside a command cgroup.
          const waiting =
            group.jobId !== undefined &&
            /^(?:63|0) 0x0 /.test(yield* file("/proc/" + pid + "/syscall"));
          return [
            {
              ...(waiting ? { waitingForStdin: true } : {}),
              pid: Number(pid),
              agent: group.agent,
              ...(group.jobId ? { jobId: group.jobId } : {}),
              name,
              rss: kb ? Number(kb) * 1024 : null,
            },
          ];
        }),
      { concurrency: 8 },
    ).pipe(Effect.map((rows) => rows.flat()));
  });
  const read = Effect.fn("SandboxResources.read")(function* (threadId: ThreadId) {
    const time = yield* Clock.currentTimeMillis;
    const scopes = yield* owned(threadId);
    const groups = scopes.map((s) => s.unit);
    const [quota, period] = (yield* file(root + "/cpu.max")).trim().split(" ").map(Number);
    const quotaBytes = finite(yield* file(root + "/memory.max"));
    // OrbStack can have a smaller *running* VM than the configured machine quota.
    const physicalBytes =
      finite(/^MemTotal:\s+(\d+)/m.exec(yield* file("/proc/meminfo"))?.[1]) * 1024;
    const memoryLimit = physicalBytes ? Math.min(quotaBytes, physicalBytes) : quotaBytes;
    if (!quota || !period || !memoryLimit) return undefined;
    const data = decode(yield* file("/run/t3-host.json"));
    const host =
      data._tag === "Some" && Math.abs(time - data.value.sampledAt) < 15000 ? data.value : null;
    const machine = yield* counters(root);
    const details = yield* Effect.forEach(scopes, (s) => counters(s.path), { concurrency: 4 });
    // Parent counters include the children. Only the process list needs a recursive walk.
    const tree = yield* Effect.forEach(scopes, scan, { concurrency: 4 });
    const rows = yield* Effect.forEach(
      tree.flatMap((t) => t.locations),
      list,
      { concurrency: 4 },
    );
    const processes = [...new Map(rows.flat().map((p) => [p.pid, p])).values()].sort(
      (a, b) => (b.rss ?? 0) - (a.rss ?? 0) || a.pid - b.pid,
    );
    const jobs = yield* Effect.forEach(
      tree.flatMap((t) => t.jobs),
      (j) =>
        Effect.gen(function* () {
          const value = yield* counters(j.path);
          return {
            id: j.id,
            agent: j.agent,
            callId: j.callId,
            load: load("job:" + j.id, time, value),
          };
        }),
      { concurrency: 4 },
    );
    const ports = yield* workspacePorts(threadId);
    return {
      threadId,
      ...(ports === undefined
        ? {}
        : { ports: ports.filter((p) => processes.some((proc) => proc.pid === p.pid)) }),
      sampledAt: time,
      host,
      cores: quota / period,
      memoryLimit,
      groups,
      sandbox: load("sandbox", time, machine),
      session: load("session:" + groups.join(","), time, details.reduce(add, zero)),
      jobs,
      processes,
    } satisfies SandboxResources;
  });
  const stop = Effect.fn("SandboxResources.stop")(function* (
    threadId: ThreadId,
    expected: readonly string[],
    pause?: Effect.Effect<boolean>,
  ) {
    const groups = yield* owned(threadId);
    // Compare the entire live set. The client cannot supply a path or select a replacement scope.
    if (
      !groups.length ||
      expected.length !== groups.length ||
      groups.some((g, i) => g.unit !== expected[i])
    )
      return false;
    if (pause && !(yield* pause)) return false;
    const result = yield* Effect.forEach(
      groups,
      (g) =>
        fs.writeFileString(g.path + "/cgroup.kill", "1").pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 4 },
    );
    if (result.every(Boolean)) return true;
    // The voluntary interruption can have removed a scope before the write.
    return (yield* owned(threadId)).length === 0;
  });
  const stopJob = Effect.fn("SandboxResources.stopJob")(function* (
    threadId: ThreadId,
    jobId: string,
  ) {
    if (!/^[a-f0-9]{32}$/.test(jobId)) return false;
    const groups = yield* owned(threadId);
    const current = yield* Effect.forEach(groups, scan, { concurrency: 4 });
    const job = current.flatMap((t) => t.jobs).find((j) => j.id === jobId);
    if (!job) return false;
    // Open first and then validate the exact descriptor that receives the signal. A replacement
    // with an identical name gets a new inode and cannot inherit an old confirmation.
    return yield* Effect.gen(function* () {
      const fd = yield* fs.open(job.path + "/cgroup.kill", { flag: "w", noFollow: true });
      const info = yield* fd.stat;
      if (Option.getOrUndefined(info.ino) !== job.inode) return false;
      yield* fd.writeAll(new Uint8Array([49]));
      return true;
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => false),
    );
  });
  return { read, stop, stopJob };
}
