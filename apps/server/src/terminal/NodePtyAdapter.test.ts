import * as NodeEvents from "node:events";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as NodePtyAdapter from "./NodePtyAdapter.ts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

function makeNativeProcess(pid = 42) {
  const events = new NodeEvents.EventEmitter();
  return {
    pid,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn((callback: (data: string) => void) => {
      events.on("data", callback);
      return {
        dispose: () => {
          events.off("data", callback);
        },
      };
    }),
    onExit: vi.fn((callback: (event: { exitCode: number; signal?: number }) => void) => {
      events.on("exit", callback);
      return {
        dispose: () => {
          events.off("exit", callback);
        },
      };
    }),
    events,
  };
}

const spawn = vi.fn(() => makeNativeProcess());

const spawnInput = { shell: "/bin/bash", cwd: ".", cols: 80, rows: 24, env: {} };

const fakeNodePty = { spawn } as unknown as typeof import("node-pty");

const layerTestFor = (platform: NodeJS.Platform = "linux") =>
  NodePtyAdapter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, platform),
        Layer.succeed(HostProcess.Architecture, "x64"),
        Layer.succeed(NodePtyAdapter.NodePtyModuleLoaderRef, () => Promise.resolve(fakeNodePty)),
      ),
    ),
  );

const layerTest = layerTestFor();

it.effect("replays an exit to late subscribers and respects unsubscription", () =>
  Effect.gen(function* () {
    const adapter = yield* PtyAdapter.PtyAdapter;
    const process = yield* adapter.spawn(spawnInput);
    const nativeProcess = spawn.mock.results.at(-1)!.value;
    const removed = vi.fn();
    process.onExit(removed)();
    nativeProcess.events.emit("exit", { exitCode: 7, signal: 2 });
    const late = vi.fn();
    process.onExit(late);
    nativeProcess.events.emit("exit", { exitCode: 9 });
    assert.equal(removed.mock.calls.length, 0);
    assert.deepEqual(late.mock.calls, [[{ exitCode: 7, signal: 2 }]]);
    assert.equal(nativeProcess.events.listenerCount("exit"), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("passes a Linux signal to the PTY and preserves shell arguments", () =>
  Effect.gen(function* () {
    const adapter = yield* PtyAdapter.PtyAdapter;
    const args = ["-c", "printf 'a b'"];
    const proc = yield* adapter.spawn({ ...spawnInput, args });
    proc.kill("SIGHUP");
    assert.deepEqual(spawn.mock.calls.at(-1)?.slice(0, 2), [spawnInput.shell, args]);
    assert.deepEqual(spawn.mock.results.at(-1)!.value.kill.mock.calls, [["SIGHUP"]]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    name: "does not rewrite initial clear on POSIX",
    platform: "linux" as const,
    exit: false,
    chunks: ["\u001b[?25l\u001b[2J$"],
    expected: ["\u001b[?25l\u001b[2J$"],
  },
])("Linux PTY: $name", ({ platform, chunks, exit, expected }) =>
  Effect.gen(function* () {
    const adapter = yield* PtyAdapter.PtyAdapter;
    const process = yield* adapter.spawn(spawnInput);
    const nativeProcess = spawn.mock.results.at(-1)!.value;
    const output: string[] = [];
    const order: string[] = [];
    const stopData = process.onData((data) => {
      output.push(data);
      order.push("data");
    });
    const stopExit = process.onExit(() => {
      order.push("exit");
    });
    for (const chunk of chunks) nativeProcess.events.emit("data", chunk);
    if (exit) {
      nativeProcess.events.emit("exit", { exitCode: 0 });
      assert.equal(order.at(-1), "exit");
    }
    assert.deepEqual(output, expected);
    stopData();
    stopExit();
  }).pipe(Effect.provide(layerTestFor(platform))),
);
