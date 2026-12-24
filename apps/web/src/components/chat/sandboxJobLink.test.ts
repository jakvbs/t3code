import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { groupJobPorts, linkSandboxJob } from "./sandboxJobLink";

const thread = ThreadId.make("here");
const runId = RunId.make("run");
const itemId = TurnItemId.make("item");
const command = {
  id: itemId,
  runId,
  type: "command_execution",
  nativeItemRef: { nativeId: "a", strength: "strong" },
};
const twin = {
  ...command,
  id: TurnItemId.make("twin"),
  nativeItemRef: { nativeId: "b", strength: "strong" },
};
const a = { id: "group-a", callId: "a" };
const b = { id: "group-b", callId: "b" };
const pending = { kind: "command" as const, taskId: "a", runId };
const jobs = [a, b];
const items = [command, twin];
it("links a native task to the exact command and keeps the detached sibling independent", () => {
  expect(linkSandboxJob(thread, a, jobs, items, [pending])).toEqual({
    item: command,
    task: pending,
  });
  expect(linkSandboxJob(thread, b, jobs, items, [pending])).toEqual({
    item: twin,
    task: undefined,
  });
  const alias = { ...pending, taskId: "background-handle", nativeItemId: "a", itemId };
  expect(linkSandboxJob(thread, a, jobs, items, [alias])?.task).toEqual(alias);
  expect(
    linkSandboxJob(thread, a, jobs, items, [{ ...pending, taskId: "handle", itemId }])?.task,
  ).toBeDefined();
});
it("never guesses from ambiguous calls or a missing native id", () => {
  expect(linkSandboxJob(thread, a, [a, { ...a, id: "duplicate" }], items, [pending])).toBeNull();
  expect(
    linkSandboxJob(thread, a, jobs, [...items, { ...command, id: twin.id }], [pending]),
  ).toBeNull();
  expect(linkSandboxJob(thread, { ...a, callId: null }, jobs, items, [pending])).toBeNull();
  expect(linkSandboxJob(thread, a, jobs, [], [pending])).toBeNull();
  expect(linkSandboxJob(thread, a, jobs, items, [pending, pending])?.task).toBeUndefined();
});
it("rejects foreign threads, stale runs, unrelated tasks and conflicting ids", () => {
  for (const other of [
    { ...pending, sourceThreadId: ThreadId.make("there") },
    { ...pending, runId: RunId.make("stale") },
    { ...pending, kind: "subagent" as const },
    { ...pending, nativeItemId: "b", itemId },
    { ...pending, itemId: twin.id },
  ])
    expect(linkSandboxJob(thread, a, jobs, items, [other])?.task).toBeUndefined();
});

it("requires a strong native command reference", () => {
  const weak = { ...command, nativeItemRef: { nativeId: "a", strength: "weak" } };
  expect(linkSandboxJob(thread, a, jobs, [weak], [pending])).toBeNull();
});

it("keeps all ports on their own job, including child processes, and never guesses a missing PID", () => {
  const processes = [
    { pid: 1, jobId: a.id },
    { pid: 2, jobId: a.id },
    { pid: 3, jobId: b.id },
  ];
  const servers = [
    { pid: 1, port: 3000 },
    { pid: 2, port: 3001 },
    { pid: 2, port: 3002 },
    { pid: 3, port: 5432 },
    { pid: null, port: 8000 },
    { pid: 5, port: 8001 },
  ];
  const { byJob, other } = groupJobPorts(processes, servers);
  expect(byJob.get(a.id)).toEqual(servers.slice(0, 3));
  expect(byJob.get(b.id)).toEqual([servers[3]]);
  expect(other).toEqual(servers.slice(4));
});
