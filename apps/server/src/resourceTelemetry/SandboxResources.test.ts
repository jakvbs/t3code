import * as NodeSqlite from "node:sqlite";
import { readJobOutput } from "./SandboxJobOutput.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { scopeOwner } from "../process/outerSandbox.ts";
import { makeSandboxResources } from "./SandboxResources.ts";

const a = ThreadId.make("sandbox-a");
const b = ThreadId.make("sandbox-b");
const provider = "t3code-codex-owner" + scopeOwner(a) + "-12345678.scope";
const terminal = "t3code-terminal-owner" + scopeOwner(a) + "-aaaaaaaa.scope";
const other = "t3code-codex-owner" + scopeOwner(b) + "-bbbbbbbb.scope";
const shared = "t3code-codex-cccccccc.scope";
const root = "/sys/fs/cgroup";
const slice = "/app.slice";
const folder = (unit: string) => root + slice + "/" + unit + "/";
const missing = (path: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method: "readFileString",
      pathOrDescriptor: path,
    }),
  );

function lab(overrides: Partial<FileSystem.FileSystem> = {}) {
  const entries = new Map<string, string>([
    [root + "/cpu.max", "400000 100000\n"],
    [root + "/memory.max", "6442450944\n"],
    [folder(provider) + "memory.current", "1024\n"],
    [folder(provider) + "memory.stat", "inactive_file 100\n"],
    [folder(provider) + "cpu.stat", "usage_usec 100\n"],
    [folder(provider) + "io.stat", "8:0 rbytes=20 wbytes=5\n"],
    [folder(terminal) + "io.stat", ""],
    [folder(provider) + "cgroup.procs", "11\n12\n"],
    ["/proc/11/status", "Name:\tbun\nVmRSS:\t150 kB\n"],
    ["/proc/11/cgroup", "0::" + slice + "/" + provider + "\n"],
    ["/proc/12/status", "Name:\tnode\n"],
    ["/proc/12/cgroup", "0::" + slice + "/" + other + "\n"],
  ]);
  const writes: string[] = [];
  const fs = FileSystem.makeNoop({
    readFileString: (path) =>
      Effect.suspend(() => {
        const value = entries.get(path);
        return value === undefined ? missing(path) : Effect.succeed(value);
      }),
    ...overrides,
    writeFileString: (path, value) =>
      Effect.sync(() => {
        writes.push(path + "=" + value);
      }),
  });
  const scope = {
    ...AgentScope.defaultValue(),
    controlGroups: Effect.succeed({
      slice,
      scopes: [other, shared, terminal, provider].map((unit) => ({
        path: slice + "/" + unit,
        agent: unit.split("-")[1]!,
        threadId: undefined,
      })),
    }),
  };
  return { entries, writes, ...makeSandboxResources(fs, scope) };
}

describe("Outer sandbox", () => {
  it.effect("excludes shared scopes, another session and PIDs no longer in the group", () =>
    Effect.gen(function* () {
      const data = yield* lab().read(a);
      expect(data?.groups).toEqual([provider, terminal]);
      expect(data?.processes).toEqual([{ name: "bun", agent: "codex", pid: 11, rss: 150 * 1024 }]);
      expect(data?.cores).toBe(4);
      expect(data?.session.memory).toBe(924);
    }),
  );
  it.effect("distinguishes an unmeasured rate from zero and expires old MacBook data", () =>
    Effect.gen(function* () {
      const { read, entries } = lab();
      entries.set(
        "/run/t3-host.json",
        JSON.stringify({
          sampledAt: 0,
          cores: 18,
          usedCores: 1,
          memory: 4096,
          usedMemory: 19,
          disk: 100,
          usedDisk: 10,
          sandboxDisk: 50,
          sandboxUsedDisk: 9,
        }),
      );
      const first = yield* read(a);
      expect(first?.host?.cores).toBe(18);
      expect(first?.session.usedCores).toBeNull();
      yield* TestClock.adjust("2 seconds");
      entries.set(folder(provider) + "cpu.stat", "usage_usec 1000100\n");
      entries.set(
        folder(provider) + "io.stat",
        "8:0 rbytes=20 wbytes=205\n8:1 rbytes=10 wbytes=90\n",
      );
      const second = yield* read(a);
      expect(second?.session.usedCores).toBe(0.5);
      expect(second?.session.ioBytesPerSecond).toBe(150);
      yield* TestClock.adjust("13 seconds");
      entries.delete(folder(terminal) + "io.stat");
      const last = yield* read(a);
      expect(last?.host).toBeNull();
      expect(last?.session.usedCores).toBe(0);
      expect(last?.session.ioBytesPerSecond).toBeNull();
    }),
  );
  it.effect("only stops a complete matching snapshot and never writes a supplied path", () =>
    Effect.gen(function* () {
      const { stop, writes } = lab();
      for (const set of [
        [],
        [provider],
        [other],
        [provider, other],
        [provider, terminal, shared],
        ["../cgroup.kill"],
      ]) {
        expect(yield* stop(a, set)).toBe(false);
      }
      expect(writes).toEqual([]);
      expect(yield* stop(a, [provider, terminal])).toBe(true);
      expect(writes.sort()).toEqual([
        folder(provider) + "cgroup.kill=1",
        folder(terminal) + "cgroup.kill=1",
      ]);
    }),
  );
});

const jobName = "job.call_abc.a1b2c3d4e5f6";
const jobFolder = folder(provider) + jobName;
const nested = jobFolder + "/workers";
const makeJob = Effect.fnUntraced(function* () {
  const local = yield* FileSystem.FileSystem;
  const dir = yield* local.makeTempDirectoryScoped();
  const original = dir + "/original";
  const replacement = dir + "/replacement";
  yield* local.writeFileString(original, "");
  yield* local.writeFileString(replacement, "");
  let switched = false;
  const children: Record<string, string[]> = {
    [folder(provider).slice(0, -1)]: [jobName, "runtime"],
    [jobFolder]: ["workers"],
  };
  const accessed: string[] = [];
  const labData = lab({
    readDirectoryEntries: (path) =>
      Effect.succeed((children[path] ?? []).map((name) => ({ name, type: "Directory" as const }))),
    stat: (path) => (path === jobFolder + "/cgroup.kill" ? local.stat(original) : missing(path)),
    open: (path, opts) => {
      accessed.push(path);
      return path === jobFolder + "/cgroup.kill"
        ? local.open(switched ? replacement : original, opts)
        : missing(path);
    },
  });
  const put = labData.entries;
  put.set(jobFolder + "/cgroup.events", "populated 1\n");
  put.set(jobFolder + "/cpu.stat", "usage_usec 25000");
  put.set(jobFolder + "/memory.current", "650");
  put.set(jobFolder + "/io.stat", "8:0 rbytes=50 wbytes=5");
  put.set(nested + "/cgroup.procs", "24\n");
  put.set("/proc/24/status", "Name:\tchild\nVmRSS:\t3 kB\n");
  put.set("/proc/24/cgroup", "0::" + nested.slice(root.length) + "\n");
  return {
    ...labData,
    accessed,
    local,
    original,
    replacement,
    switchFile: () => {
      switched = true;
    },
  };
});

describe("Per-command processes", () => {
  it.effect("attributes nested processes without double counting parent counters", () =>
    Effect.gen(function* () {
      const lab = yield* makeJob();
      const first = yield* lab.read(a);
      expect(first?.jobs).toHaveLength(1);
      const job = first!.jobs[0]!;
      expect(job.callId).toBe("call_abc");
      expect(job.load.memory).toBe(650);
      expect(first!.session.memory).toBe(924);
      expect(first!.processes.find((p) => p.pid === 24)?.jobId).toBe(job.id);
      expect(first!.processes.find((p) => p.pid === 11)?.jobId).toBeUndefined();
      yield* TestClock.adjust("1 second");
      lab.entries.set(jobFolder + "/cpu.stat", "usage_usec 525000");
      expect((yield* lab.read(a))?.jobs[0]?.load.usedCores).toBe(0.5);
      lab.entries.set(jobFolder + "/cgroup.events", "populated 0\n");
      expect((yield* lab.read(a))?.jobs).toEqual([]);
      expect(yield* lab.stopJob(a, job.id)).toBe(false);
      expect(lab.accessed).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("only stops a live job in its own session, using the checked open descriptor", () =>
    Effect.gen(function* () {
      const lab = yield* makeJob();
      const job = (yield* lab.read(a))!.jobs[0]!;
      expect(yield* lab.stopJob(b, job.id)).toBe(false);
      expect(yield* lab.stopJob(a, "../" + jobName)).toBe(false);
      expect(yield* lab.stopJob(a, job.callId!)).toBe(false);
      expect(lab.accessed).toEqual([]);
      expect(yield* lab.stopJob(a, job.id)).toBe(true);
      expect(yield* lab.local.readFileString(lab.original)).toBe("1");
      expect(lab.writes).toEqual([]);
      lab.switchFile();
      expect(yield* lab.stopJob(a, job.id)).toBe(false);
      expect(yield* lab.local.readFileString(lab.replacement)).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

it.effect("displays the smaller of the live VM and machine memory ceilings", () =>
  Effect.gen(function* () {
    const { read, entries } = lab();
    entries.set("/proc/meminfo", "MemTotal:       2097152 kB\n");
    expect((yield* read(a))?.memoryLimit).toBe(2147483648);
    entries.set("/proc/meminfo", "MemTotal:       16777216 kB\n");
    expect((yield* read(a))?.memoryLimit).toBe(6442450944);
  }),
);
it.effect("reads only the requested owner's saved job, including after a reconnect", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const job = scopeOwner("job");
    const db = new NodeSqlite.DatabaseSync(dir + "/job-output.sqlite");
    try {
      db.exec(
        "CREATE TABLE jobs (id,agent,owner,call_id,started,updated,total,dropped,pid,name);CREATE TABLE chunks (seq,job,stream,body,pos)",
      );
      db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?)").run(
        job,
        "claude",
        scopeOwner(a),
        "_",
        123,
        124,
        11,
        0,
        410,
        "bash",
      );
      const add = db.prepare("INSERT INTO chunks VALUES(?,?,?,?,?)");
      add.run(1, job, "stdout", new TextEncoder().encode("first"), 5);
      add.run(2, job, "stderr", new TextEncoder().encode("second"), 11);
    } finally {
      db.close();
    }
    const history = yield* readJobOutput(dir, a);
    expect(history.recent.map((r) => r.id)).toEqual([job]);
    expect(history.chunks).toHaveLength(0);
    expect((yield* readJobOutput(dir, b)).recent).toHaveLength(0);
    expect((yield* readJobOutput(dir, b, job)).found).toBe(false);
    expect((yield* readJobOutput(dir, a, "../" + job)).found).toBe(false);
    const all = yield* readJobOutput(dir, a, job);
    expect(all.chunks.map((c) => [c.stream, c.text])).toEqual([
      ["stdout", "first"],
      ["stderr", "second"],
    ]);
    expect((yield* readJobOutput(dir, a, job, 1)).chunks.map((c) => c.text)).toEqual(["second"]);
    expect((yield* readJobOutput(dir, a, job, all.cursor)).chunks).toHaveLength(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);
