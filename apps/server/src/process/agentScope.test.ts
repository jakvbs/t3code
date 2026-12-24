// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, ownedAgentSlice } from "./agentScope.ts";
import { scopeOwner } from "./outerSandbox.ts";

const GiB = 1024 ** 3;

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    /** The calls that have exited. */
    readonly completed: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    /** Units the journal records as killed by systemd-oomd. */
    readonly oomdKills: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    leftovers = false,
    liveOwner = false,
    slow = false,
    sandboxUnit,
  }: {
    readonly oomPolicy?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    /** Every systemd call takes a second on the test clock, which runs alongside `body`. */
    readonly slow?: boolean;
    readonly sandboxUnit?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const completed: Array<ReadonlyArray<string>> = [];
    const firstCall = yield* Deferred.make<void>();
    const failingVerbs = new Set<string>();
    const oomdKills = new Set<string>();
    const memory = { total: 16 * GiB, swapKb: 2 * 1024 ** 2 };
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb?.startsWith("--user-unit=")) {
            return output(oomdKills.has(verb.slice("--user-unit=".length)) ? "killed\n" : "");
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }).pipe(
          Effect.tap(() => Deferred.succeed(firstCall, undefined)),
          Effect.tap(() => (slow ? Effect.sleep("1 second") : Effect.void)),
          Effect.tap(() => Effect.sync(() => completed.push(args))),
        ),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const acquire = make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        T3CODE_OUTER_SANDBOX: sandboxUnit ?? "t3-work.service",
        T3CODE_JOB_RUNTIME: sandboxUnit ? "/opt/t3/job-lab" : undefined,
        XDG_RUNTIME_DIR: "/run/user/1",
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        // Synchronous, so TestClock.adjust runs a stop from its sleep to its next one.
        readFileString: (path) =>
          Effect.sync(() => {
            if (path === "/proc/meminfo") {
              return `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`;
            }
            const target = path.replace("/sys/fs/cgroup", cgroupRoot);
            return NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
          }),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    const running = acquire.pipe(
      Effect.flatMap((scope) =>
        body({
          scope,
          units,
          calls,
          completed,
          failingVerbs,
          oomdKills,
          stateDir,
          cgroupRoot,
          memory,
        }),
      ),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
    if (!slow) return yield* running;
    const fiber = yield* Effect.forkChild(running);
    yield* Deferred.await(firstCall);
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(fiber);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

/** Reports an exit no journal record explains, so stop() looks for one until it gives up. */
const stopUnexplained = Effect.fnUntraced(function* (
  scope: Effect.Success<typeof make>,
  unit: string,
) {
  const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
  yield* TestClock.adjust("2 seconds");
  yield* Fiber.join(stopping);
});

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
    procs = [],
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
    readonly procs?: ReadonlyArray<number>;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
    procs.map((pid) => `${pid}\n`).join(""),
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("starts job accounting before the provider forks and leaves terminals alone", () =>
    withFakeSystemd(
      ({ scope }) =>
        Effect.gen(function* () {
          for (const name of ["codex", "acp", "pi", "claude", "opencode"]) {
            const input = { name, command: "agent", args: ["one argument"], threadId: "a" };
            const launch = yield* scope.wrap(input);
            expect(
              launch.args.slice(launch.args.indexOf("--") + 1, launch.args.indexOf("--") + 3),
            ).toEqual(["/opt/t3/job-lab/scope.sh", name]);
            expect(launch.args.at(-1)).toBe("one argument");
            expect((yield* scope.wrap({ ...input, shared: true })).args).not.toContain(
              "/opt/t3/job-lab/scope.sh",
            );
          }
          const terminal = yield* scope.wrap({
            name: "terminal",
            command: "agent",
            args: [],
            workspaceThreadId: "a",
          });
          expect(terminal.args).not.toContain("/opt/t3/job-lab/scope.sh");
          expect(terminal.args).toContain("/opt/t3/workspaces/enter.py");
        }),
      { sandboxUnit: "rehearsal.service" },
    ),
  );

  it.effect(
    "binds the scoped terminal to the actual T3 service, including a parallel rehearsal",
    () =>
      withFakeSystemd(
        ({ scope }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "terminal",
              workspaceThreadId: "a",
              survivesRestart: true,
            });
            expect(launch.args).toContain("--property=BindsTo=rehearsal.service");
            expect(launch.args).toContain("--property=Before=rehearsal.service");
            expect(launch.unit).toMatch(/^t3code-terminal-owner[0-9a-f]{32}-[0-9a-f]{8}\.scope$/);
          }),
        { sandboxUnit: "rehearsal.service" },
      ),
  );

  it.effect(
    "stops a provider runtime without killing independent jobs, even after reuse of the thread",
    () =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const input = { name: "claude", threadId: "a", command: "agent", args: [] };
            const unit = unitOf(yield* scope.wrap(input));
            exitedAgent(units, cgroupRoot, unit, {
              populated: true,
              oomKills: 0,
              oomPolicy: "continue",
            });
            const base = NodePath.join(cgroupRoot, unit);
            NodeFS.mkdirSync(NodePath.join(base, "runtime"));
            NodeFS.mkdirSync(NodePath.join(base, "job.call.aaaaaaaaaaaa"));
            // A new provider may have replaced the old one before its exit hook fires.
            yield* scope.wrap(input);
            yield* scope.stop(unit);
            expect(NodeFS.readFileSync(NodePath.join(base, "runtime/cgroup.kill"), "utf8")).toBe(
              "1",
            );
            expect(NodeFS.existsSync(NodePath.join(base, "cgroup.kill"))).toBe(false);
            expect(
              NodeFS.existsSync(NodePath.join(base, "job.call.aaaaaaaaaaaa/cgroup.kill")),
            ).toBe(false);
            expect(calls.some((args) => args.includes("stop") && args.includes(unit))).toBe(false);
          }),
        { sandboxUnit: "rehearsal.service" },
      ),
  );

  it.effect("observes the agent in the runtime subgroup when a tool trips the memory limit", () =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const unit = unitOf(
            yield* scope.wrap({ name: "codex", threadId: "a", command: "agent", args: [] }),
          );
          yield* scope.hold(unit, 123);
          exitedAgent(units, cgroupRoot, unit, {
            populated: true,
            oomKills: 1,
            oomPolicy: "continue",
          });
          const runtime = NodePath.join(cgroupRoot, unit, "runtime");
          NodeFS.mkdirSync(runtime);
          NodeFS.writeFileSync(NodePath.join(runtime, "cgroup.procs"), "123\n");
          const check = yield* Effect.forkChild(scope.oomKilled("a"));
          yield* TestClock.adjust("4 seconds");
          expect(yield* Fiber.join(check)).toBe(false);
          NodeFS.writeFileSync(NodePath.join(runtime, "cgroup.procs"), "");
          yield* stopUnexplained(scope, unit);
          expect(yield* scope.oomKilled("a")).toBe(false);
        }),
      { sandboxUnit: "rehearsal.service" },
    ),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        const mcp = { command: "agent", args: [], name: "mcp", workspaceThreadId: "a" };
        const client = yield* scope.wrap(mcp);
        expect(unitOf(client)).toContain(`-owner${scopeOwner("a")}-`);
        expect(unitOf(yield* scope.wrap(mcp))).not.toBe(unitOf(client));
        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect("attributes an isolated Codex OOM to the initiating thread", () =>
    withFakeSystemd(({ scope, units, calls }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(agent.args).toContain("--property=OOMPolicy=continue");
        units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);

        const executable = String(agent.args.at(-1));
        const codex = yield* launchCodex(scope, "a", {
          PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
        });
        // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
        const anchored = String(codex.args.at(-2));
        expect(NodePath.isAbsolute(anchored)).toBe(true);
        expect(NodePath.resolve(anchored)).toBe(executable);
        expect(codex.args).toContain("--property=OOMPolicy=continue");
        expect(codex.args).not.toContain("--property=OOMPolicy=stop");
        expect(codex.args).toContain("--property=TimeoutStopSec=1s");
        expect(codex.args).not.toContain("--collect");
        expect(unitOf(codex)).toMatch(/^t3code-codex-owner/);
        units.set(unitOf(codex), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);
        units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        expect(
          calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
        ).not.toEqual([]);
      }),
    ),
  );

  it.effect("labels a continuing scope only for the agent's own OOM kill", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agentPid = 100;
        const launch = Effect.fnUntraced(function* (threadId: string) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, agentPid);
          const observe = (oomKills: number, procs: ReadonlyArray<number>) =>
            exitedAgent(units, cgroupRoot, unit, {
              populated: true,
              oomPolicy: "continue",
              oomKills,
              procs,
            });
          return { unit, observe };
        });

        // A tool's kill was counted while the agent lived; only the next one is the agent's.
        const own = yield* launch("own");
        own.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("own")).toBe(false);
        own.observe(2, [200]);
        yield* scope.stop(own.unit, { sigkill: true });
        expect(yield* scope.oomKilled("own")).toBe(true);

        const tool = yield* launch("tool");
        tool.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("tool")).toBe(false);
        tool.observe(1, [200]);
        yield* stopUnexplained(scope, tool.unit);
        expect(yield* scope.oomKilled("tool")).toBe(false);

        // The same count after an exit that no unexpected SIGKILL caused.
        const exited = yield* launch("exited");
        exited.observe(1, [200]);
        yield* scope.stop(exited.unit, { sigkill: false });
        expect(yield* scope.oomKilled("exited")).toBe(false);

        const forced = yield* launch("forced");
        forced.observe(1, [agentPid, 200]);
        expect(yield* scope.kill("forced")).toBe(true);
        forced.observe(1, [200]);
        yield* scope.stop(forced.unit, { sigkill: true });
        expect(yield* scope.oomKilled("forced")).toBe(false);

        // Someone's kill -9 of the agent, with nothing OOM-killed.
        const single = yield* launch("single");
        single.observe(0, [200]);
        yield* stopUnexplained(scope, single.unit);
        expect(yield* scope.oomKilled("single")).toBe(false);
      }),
    ),
  );

  it.effect("labels a whole-scope kill only when the journal blames systemd-oomd", () =>
    withFakeSystemd(({ scope, oomdKills }) =>
      Effect.gen(function* () {
        // Both units have unloaded as a success by the time the turn fails.
        const killScope = Effect.fnUntraced(function* (threadId: string, byOomd: boolean) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, 100);
          const labeled = yield* Effect.forkChild(scope.oomKilled(threadId));
          const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
          yield* TestClock.adjust("100 millis");
          // The record follows the exit of the scope's last process.
          if (byOomd) oomdKills.add(unit);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(stopping);
          return yield* Fiber.join(labeled);
        });
        expect(yield* killScope("oomd", true)).toBe(true);
        expect(yield* killScope("manual", false)).toBe(false);
      }),
    ),
  );

  it.effect("labels an OOM kill whose exit arrives late, before the delayed stop", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(unit, 100);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [200],
        });
        // The turn fails on the closed pipe before the exit reaches stop().
        const labeled = yield* Effect.forkChild(scope.oomKilled("a"));
        yield* TestClock.adjust("100 millis");
        yield* Effect.forkChild(scope.stop(unit, { sigkill: true, stopDelay: "2 seconds" }));
        yield* TestClock.adjust("100 millis");
        expect(yield* Fiber.join(labeled)).toBe(true);
        expect(stopsOf(calls)).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("retries a stop systemctl failed, which would leave the holder running", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 0,
          procs: [200],
        });
        failingVerbs.add("show");
        yield* scope.stop(unit);
        // The thread's next session does not end the retries.
        yield* scope.clear("a");
        failingVerbs.delete("show");
        failingVerbs.add("stop");
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls)).toHaveLength(1);
        failingVerbs.delete("stop");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("1 minute");
        expect(stopsOf(calls)).toHaveLength(2);
      }),
    ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills only the requested owner and spares shared services (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            const shared = yield* scope.wrap({
              name: "opencode",
              command: "agent",
              args: [],
              threadId: "shared",
              shared: true,
            });
            exitedAgent(units, cgroupRoot, unitOf(shared), { populated: true, oomKills: 0 });
            expect(yield* scope.kill("shared")).toBe(false);
            expect(
              NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(shared), "cgroup.kill")),
            ).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(yield* scope.kill("b")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, memory }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${12 * GiB}`, `MemoryMax=${14 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16.5 * GiB}`, `MemoryMax=${19.25 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${12 * GiB}`, `MemoryMax=${14 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${19.25 * GiB}`]);
      }),
    ),
  );

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=1s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(terminal.args).toContain("--no-ask-password");
          expect(terminal.args).toContain("--property=OOMPolicy=stop");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("startup waits only for the cleanup of leftover agents", () =>
    withFakeSystemd(
      ({ completed }) =>
        Effect.sync(() =>
          // The state check and the stop. The scope probe and slice limits can finish later.
          expect(completed.length, "systemd calls awaited before startup").toBe(2),
        ),
      { leftovers: true, slow: true },
    ),
  );

  it.effect("first uses share one scope setup, even when another waiter is interrupted", () =>
    withFakeSystemd(
      ({ scope, calls, completed }) =>
        Effect.gen(function* () {
          const setupOf = (from: ReadonlyArray<ReadonlyArray<string>>) =>
            from.filter(([, verb]) => verb === "--scope" || verb === "set-property");
          const interrupted = yield* Effect.forkChild(scope.controlGroups, {
            startImmediately: true,
          });
          const reading = yield* Effect.forkChild(
            scope.controlGroups.pipe(Effect.map(() => setupOf(completed).length)),
            { startImmediately: true },
          );
          const launching = yield* Effect.forkChild(
            scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
            { startImmediately: true },
          );
          yield* Fiber.interrupt(interrupted);

          expect(yield* Fiber.join(reading)).toBe(3);
          expect(unitOf(yield* Fiber.join(launching))).toMatch(/^t3code-t-/);
          expect(setupOf(calls)).toHaveLength(3);
        }),
      { slow: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );
});
