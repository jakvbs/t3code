import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
import * as NodeTest from "node:test";
import { createBridge, inspectMachine } from "../connection.mjs";
import { createEdge } from "../edge.mjs";

const machineId = "A".repeat(26);
function processWithPipes() {
  return Object.assign(new NodeEvents.EventEmitter(), {
    stdin: new NodeStream.PassThrough(),
    stdout: new NodeStream.PassThrough(),
    stderr: new NodeStream.PassThrough(),
    kill: NodeTest.mock.fn(),
  });
}

function setup(t) {
  const record = {
    id: machineId,
    name: "t3-work",
    state: "running",
    config: { isolated: true, isolate_network: true, forward_ssh_agent: false },
  };
  const host = {
    record,
    mounts: "",
    config: t.mock.fn(() => host.mounts),
    report: t.mock.fn(),
    sample: t.mock.fn(async () => ({ usedCores: 1 })),
    info: t.mock.fn(async () => JSON.stringify({ record })),
    relays: [],
    jobs: [],
    commands: new NodeEvents.EventEmitter(),
    tunnels: [],
  };
  function orb(args, timeout, signal) {
    if (args[0] === "info" && args[3] === machineId) return host.info(timeout, signal);
    if (args.join(" ") === "config get machine.t3-work.mounts") return host.config(timeout, signal);
    throw new Error("Unexpected OrbStack command");
  }
  const edge = createEdge({
    openTunnel(owner, port) {
      const child = processWithPipes();
      host.tunnels.push({ owner, port, child });
      return child;
    },
  });
  const bridge = createBridge({
    report: host.report,
    edge,
    inspect: () => inspectMachine(orb, "t3-work", machineId),
    openRelay() {
      const relay = processWithPipes();
      const sent = [];
      relay.stdin.on("data", (chunk) => sent.push(JSON.parse(chunk)));
      host.relays.push({
        relay,
        sent,
        receive: (msg) => relay.stdout.write(JSON.stringify(msg) + "\n"),
      });
      return relay;
    },
    sample: host.sample,
    startCommand(args) {
      const child = processWithPipes();
      child.args = args;
      host.jobs.push(child);
      host.commands.emit("start", child);
      return { child, stop: child.kill };
    },
  });
  t.after(bridge.stop);
  return { ...bridge, host, edge };
}

async function grant(bridge, threadId = "thread") {
  const { value } = await bridge.access(threadId);
  const pending = bridge.access(threadId, true, value.revision, () => false);
  const { sent, receive } = bridge.host.relays.at(-1);
  const request = sent.at(-1);
  NodeAssert.equal(request.type, "set");
  receive({ type: "state", id: request.id, accepted: true });
  NodeAssert.equal((await pending).value.enabled, true);
}

const command = {
  type: "request",
  op: "exec",
  id: "1",
  threadId: "thread",
  args: ["test"],
  input: "",
};

const browse = {
  type: "request",
  op: "browse",
  id: "2",
  threadId: "thread",
  args: ["snapshot", "--tab", "work-mail"],
};

NodeTest.test(
  "Agent Edge needs an authenticated session and never grants host execution",
  async (t) => {
    const bridge = setup(t);
    const { host, access } = bridge;
    await bridge.refresh();
    const { receive, sent } = host.relays[0];
    receive(browse);
    NodeAssert.equal(sent.at(-1).code, 126);
    receive({ type: "ready" });
    for (const threadId of [undefined, null, "", " ", 7]) {
      receive({ ...browse, threadId });
      NodeAssert.equal(sent.at(-1).code, 126);
    }
    receive({ ...browse, input: "c3RkaW4=" });
    NodeAssert.equal(sent.at(-1).code, 2);
    receive({ ...browse, args: ["tools"] });
    NodeAssert.match(Buffer.from(sent.at(-1).out, "base64").toString(), /snapshot/);
    NodeAssert.equal(host.jobs.length, 0);

    await grant(bridge, "parent");
    receive({ ...command, threadId: "parent", op: "other" });
    NodeAssert.equal(sent.at(-1).code, 126);
    receive({ ...browse, threadId: "parent", args: ["install"] });
    NodeAssert.equal(sent.at(-1).code, 2);
    receive(browse);
    const [job] = host.jobs;
    NodeAssert.deepEqual(job.args, [
      NodeOS.homedir() + "/.local/bin/browse",
      "snapshot",
      "--json",
      '{"tab":"work-mail"}',
    ]);
    NodeAssert.equal(job.stdin.writableEnded, true);
    NodeAssert.equal(job.stdin.readableLength, 0);
    job.stdout.write("page");
    job.stderr.write("warning");
    job.emit("close", 4);
    NodeAssert.deepEqual(sent.slice(-3), [
      { type: "reply", id: browse.id, out: Buffer.from("page").toString("base64"), stderr: false },
      {
        type: "reply",
        id: browse.id,
        out: Buffer.from("warning").toString("base64"),
        stderr: true,
      },
      { type: "reply", id: browse.id, code: 4 },
    ]);
    receive(command);
    NodeAssert.equal(sent.at(-1).code, 126);
    NodeAssert.equal(host.jobs.length, 1);
    NodeAssert.equal((await access("thread")).value.enabled, false);
    NodeAssert.equal((await access("parent")).value.enabled, true);
  },
);

NodeTest.test(
  "turning off exec leaves Edge running until the session or client ends",
  async (t) => {
    const bridge = setup(t);
    const { host, access } = bridge;
    await bridge.refresh();
    const { receive, sent } = host.relays[0];
    receive({ type: "ready" });
    await grant(bridge);
    receive(command);
    receive(browse);
    const [exec, edge] = host.jobs;
    const pending = access("thread", false);
    receive({ type: "state", id: sent.at(-1).id, accepted: true });
    NodeAssert.equal((await pending).value.enabled, false);
    NodeAssert.equal(exec.kill.mock.callCount(), 1);
    NodeAssert.equal(edge.kill.mock.callCount(), 0);
    receive({ ...browse, id: "3", threadId: "child" });
    const child = host.jobs[2];
    receive({ type: "revoke", threadId: "thread" });
    NodeAssert.equal(edge.kill.mock.callCount(), 1);
    NodeAssert.equal(child.kill.mock.callCount(), 0);
    receive({ type: "cancel", id: "3" });
    NodeAssert.equal(child.kill.mock.callCount(), 1);
    receive({ ...browse, id: "4", threadId: "child" });
    receive({ type: "offline" });
    NodeAssert.equal(host.jobs[3].kill.mock.callCount(), 1);
    receive(browse);
    NodeAssert.equal(sent.at(-1).code, 126);
    NodeAssert.equal(host.jobs.length, 4);
  },
);

const preview = {
  type: "request",
  op: "edge",
  id: "3",
  threadId: "thread",
  action: "open",
  port: 5173,
};

NodeTest.test("a session can manage its own preview with host execution off", async (t) => {
  const bridge = setup(t);
  const { host } = bridge;
  await bridge.refresh();
  const { receive, sent, relay } = host.relays[0];
  receive(preview);
  NodeAssert.equal(sent.at(-1).code, 126);
  receive({ type: "ready" });
  receive({ ...preview, threadId: "" });
  NodeAssert.equal(sent.at(-1).code, 126);
  NodeAssert.equal(host.tunnels.length, 0);

  const before = sent.length;
  const opened = NodeEvents.once(relay.stdin, "data");
  receive(preview);
  const [{ owner, port, child }] = host.tunnels;
  NodeAssert.equal(owner, "39200d1e8a8dbbb6d7bcea51e02b99f0");
  NodeAssert.equal(port, 5173);
  NodeAssert.equal(child.stdin.read().toString(), "watch\n");
  NodeAssert.equal(sent.length, before);
  child.stdout.write("42:40000:12345\n");
  await opened;
  const url = Buffer.from(sent.at(-1).out, "base64").toString();
  NodeAssert.match(url, /^http:\/\/[0-9a-f]{32}\.localhost:\d+\/\n$/);
  NodeAssert.deepEqual(sent.slice(before), [
    { type: "reply", id: preview.id, code: 0, out: Buffer.from(url).toString("base64") },
  ]);
  receive({ type: "cancel", id: preview.id });
  receive(command);
  NodeAssert.equal(sent.at(-1).code, 126);
  NodeAssert.equal(host.jobs.length, 0);

  async function request(fields) {
    const reply = NodeEvents.once(relay.stdin, "data");
    receive({ ...preview, ...fields });
    await reply;
    return sent.at(-1);
  }
  const list = { action: "list", port: undefined };
  NodeAssert.equal((await request({ ...list, threadId: "child" })).out, "");
  NodeAssert.equal((await request({ action: "close", threadId: "child" })).code, 1);
  await grant(bridge);
  const off = bridge.access("thread", false);
  receive({ type: "state", id: sent.at(-1).id, accepted: true });
  NodeAssert.equal((await off).value.enabled, false);
  NodeAssert.equal(Buffer.from((await request(list)).out, "base64").toString(), "5173\t" + url);
  NodeAssert.equal((await request({ action: "close" })).code, 0);
  NodeAssert.equal(child.kill.mock.callCount(), 1);
  NodeAssert.equal((await request(list)).out, "");
});

NodeTest.test(
  "session end and bridge loss cancel pending previews without late replies",
  async (t) => {
    const bridge = setup(t);
    await bridge.refresh();
    const first = bridge.host.relays[0];
    first.receive({ type: "ready" });
    first.receive(preview);
    first.receive({ ...preview, threadId: "child", id: "4" });
    const [parent, child] = bridge.host.tunnels;
    first.receive({ type: "revoke", threadId: "thread" });
    NodeAssert.equal(parent.child.kill.mock.callCount(), 1);
    NodeAssert.equal(child.child.kill.mock.callCount(), 0);
    first.relay.emit("exit");
    NodeAssert.equal(child.child.kill.mock.callCount(), 1);
    await bridge.refresh();
    const next = bridge.host.relays[1];
    next.receive({ type: "ready" });
    const codes = ({ sent }) => sent.filter((msg) => msg.type === "reply").map((msg) => msg.code);
    NodeAssert.deepEqual(codes(next), []);
    NodeAssert.deepEqual(codes(first), [126]);

    const stale = Promise.withResolvers();
    const handle = t.mock.method(bridge.edge, "handle");
    handle.mock.mockImplementationOnce(() => stale.promise);
    next.receive({ ...preview, action: "close" });
    next.receive({ type: "offline" });
    next.receive({ type: "ready" });
    stale.resolve({ code: 0, out: "b2xk" });
    handle.mock.mockImplementationOnce(async () => {
      throw new Error("private error");
    });
    const reply = NodeEvents.once(next.relay.stdin, "data");
    next.receive(preview);
    await reply;
    NodeAssert.deepEqual(codes(next), [126, 1]);
    NodeAssert.equal(next.sent.at(-1).error, "Preview unavailable.");
  },
);

NodeTest.test(
  "a failed sample leaves the grant and running command intact until control is lost",
  async (t) => {
    const bridge = setup(t);
    const { host, access, refresh } = bridge;
    host.sample.mock.mockImplementation(async () => {
      throw new Error("vm_stat failed");
    });
    await refresh();
    const { receive, sent } = host.relays[0];
    NodeAssert.equal((await access("thread")).code, 503);
    receive({ type: "ready" });
    await grant(bridge);
    receive(command);
    const [job] = host.jobs;
    await refresh();
    NodeAssert.equal((await access("thread")).value.enabled, true);
    NodeAssert.equal(job.kill.mock.callCount(), 0);
    NodeAssert.deepEqual(
      host.report.mock.calls.map((c) => c.arguments[0]),
      ["metrics unavailable"],
    );
    job.stdout.write("ok");
    NodeAssert.equal(sent.at(-1).out, Buffer.from("ok").toString("base64"));
    NodeAssert.ok(!sent.some((msg) => msg.type === "metrics"));
    const old = await access("other");
    const pending = access("other", true, old.value.revision, () => false);
    const { id } = sent.at(-1);
    receive({ type: "offline" });
    NodeAssert.equal(job.kill.mock.callCount(), 1);
    NodeAssert.equal((await access("thread")).code, 503);
    receive({ type: "ready" });
    receive({ type: "state", id, accepted: true });
    NodeAssert.equal((await pending).code, 409);
    NodeAssert.equal((await access("thread")).value.enabled, false);
    NodeAssert.equal((await access("other")).value.enabled, false);
  },
);

NodeTest.test("one slow orb info gets a retry within the trust check budget", async (t) => {
  const bridge = setup(t);
  const { host, access, refresh } = bridge;
  const timeout = async () => {
    throw Object.assign(new Error("orb info timed out"), { killed: true, signal: "SIGKILL" });
  };
  await refresh();
  const { relay, receive } = host.relays[0];
  receive({ type: "ready" });
  await grant(bridge);
  receive(command);
  host.info.mock.mockImplementationOnce(timeout);
  await refresh();
  NodeAssert.equal((await access("thread")).value?.enabled, true);
  NodeAssert.equal(host.jobs[0].kill.mock.callCount(), 0);
  NodeAssert.equal(host.info.mock.callCount(), 3);
  NodeAssert.equal(host.info.mock.calls[1].arguments[0], 4000);
  NodeAssert.ok(host.info.mock.calls[2].arguments[0] <= 4000);
  host.info.mock.mockImplementation(timeout);
  await refresh();
  NodeAssert.equal(host.info.mock.callCount(), 5);
  NodeAssert.equal((await access("thread")).code, 503);
  NodeAssert.equal(host.jobs[0].kill.mock.callCount(), 1);
  NodeAssert.equal(relay.kill.mock.callCount(), 1);
  NodeAssert.equal(host.report.mock.calls.at(-1).arguments[0], "orb info unavailable");
});

NodeTest.test(
  "report one line per outage reason and recover only when control is ready",
  async (t) => {
    const { host, refresh } = setup(t);
    host.mounts = "/unexpected";
    await refresh();
    await refresh();
    host.mounts = "";
    for (let i = 0; i < 3; i++) {
      await refresh();
      host.relays.at(-1).relay.emit("exit", 1);
    }
    await refresh();
    const { receive } = host.relays.at(-1);
    receive({ type: "ready" });
    await refresh();
    NodeAssert.deepEqual(
      host.report.mock.calls.map((c) => c.arguments[0]),
      ["machine verification failed", "relay disconnected", "connection restored"],
    );
  },
);

NodeTest.test("a slow first probe and its retry can each win and cancel their peer", async (t) => {
  const { host, refresh, access } = setup(t);
  await refresh();
  host.relays[0].receive({ type: "ready" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const winner of [0, 1]) {
    const probes = [];
    host.info.mock.mockImplementation((timeout, signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      probes.push({ timeout, signal, resolve });
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
      return promise;
    });
    const pending = refresh();
    NodeAssert.equal(probes[0].timeout, 4000);
    t.mock.timers.tick(2000);
    await Promise.resolve();
    NodeAssert.equal(probes.length, 2);
    const peer = probes[1 - winner].signal;
    NodeAssert.equal(peer.aborted, false);
    t.mock.timers.tick(1500);
    probes[winner].resolve(JSON.stringify({ record: host.record }));
    await pending;
    NodeAssert.equal(peer.aborted, true);
    NodeAssert.equal((await access("thread")).code, 200);
  }
});

NodeTest.test("retry a failed mount command once, never a returned mount list", async (t) => {
  const { host, refresh } = setup(t);
  host.config.mock.mockImplementationOnce(() => {
    throw new Error("temporary");
  });
  await refresh();
  NodeAssert.equal(host.config.mock.callCount(), 2);
  NodeAssert.equal(host.relays.length, 1);
  host.mounts = "/Users";
  await refresh();
  NodeAssert.equal(host.config.mock.callCount(), 3);
  NodeAssert.equal(host.relays[0].relay.kill.mock.callCount(), 1);
  NodeAssert.equal(host.report.mock.calls.at(-1).arguments[0], "machine verification failed");
});

NodeTest.test(
  "identity, isolation and mounts gate both initial attachment and continued access",
  async (t) => {
    const bridge = setup(t);
    const { host, access, refresh } = bridge;
    const { record } = host;
    for (const [object, key, invalid] of [
      [record, "id", "B".repeat(26)],
      [record, "name", "other"],
      [record, "state", "stopped"],
      [record.config, "isolated", false],
      [record.config, "isolate_network", false],
      [record.config, "forward_ssh_agent", true],
      [host, "mounts", "/Users"],
    ]) {
      const original = object[key];
      const count = host.relays.length;
      object[key] = invalid;
      await refresh();
      NodeAssert.equal(host.relays.length, count, key);
      object[key] = original;
      await refresh();
      const { relay, receive } = host.relays.at(-1);
      NodeAssert.equal((await access("thread")).code, 503);
      receive({ type: "ready" });
      NodeAssert.equal((await access("thread")).value.enabled, false);
      await grant(bridge);
      receive(command);
      receive(browse);
      object[key] = invalid;
      await refresh();
      NodeAssert.equal(relay.kill.mock.callCount(), 1, key);
      NodeAssert.equal(host.jobs.at(-2).kill.mock.callCount(), 1, key);
      NodeAssert.equal(host.jobs.at(-1).kill.mock.callCount(), 1, key);
      NodeAssert.equal((await access("thread")).code, 503);
      object[key] = original;
    }
  },
);

NodeTest.test(
  "a slow sample cannot overlap, hold up trust checks or publish into a replacement relay",
  async (t) => {
    const bridge = setup(t);
    const { host, refresh, access } = bridge;
    await refresh();
    const first = host.relays[0];
    first.receive({ type: "ready" });
    await grant(bridge);
    const started = Promise.withResolvers();
    const sample = Promise.withResolvers();
    host.sample.mock.mockImplementationOnce(() => {
      started.resolve();
      return sample.promise;
    });
    const slow = refresh();
    await started.promise;
    await refresh();
    NodeAssert.equal(host.sample.mock.callCount(), 2);
    const unavailable = async () => {
      throw new Error("orb unavailable");
    };
    host.info.mock.mockImplementationOnce(unavailable);
    host.info.mock.mockImplementationOnce(unavailable, host.info.mock.callCount() + 1);
    await refresh();
    NodeAssert.equal((await access("thread")).code, 503);
    await refresh();
    const next = host.relays[1];
    next.receive({ type: "ready" });
    first.relay.emit("exit");
    sample.resolve({ usedCores: 42 });
    await slow;
    NodeAssert.equal((await access("thread")).value.enabled, false);
    NodeAssert.deepEqual(next.sent, []);
    await refresh();
    NodeAssert.deepEqual(next.sent, [{ type: "metrics", value: { usedCores: 1 } }]);
  },
);

NodeTest.test(
  "transport loss during a single in-flight check immediately revokes and discards its result",
  async (t) => {
    const bridge = setup(t);
    const { host, refresh, access } = bridge;
    await refresh();
    const { relay, receive } = host.relays[0];
    receive({ type: "ready" });
    await grant(bridge);
    receive(command);
    const info = Promise.withResolvers();
    host.info.mock.mockImplementationOnce(() => info.promise);
    const checking = refresh();
    await refresh();
    NodeAssert.equal(host.info.mock.callCount(), 2);
    const closed = NodeEvents.once(relay.stdout, "end");
    relay.stdout.end();
    await closed;
    NodeAssert.equal((await access("thread")).code, 503);
    NodeAssert.equal(host.jobs[0].kill.mock.callCount(), 1);
    info.resolve(JSON.stringify({ record: host.record }));
    await checking;
    NodeAssert.equal(host.relays.length, 1);
    await refresh();
    NodeAssert.equal(host.relays.length, 2);
    NodeAssert.equal((await access("thread")).code, 503);
  },
);

const target = { threadId: "thread", environmentId: "local" };
const suffix = "/items/a%2Fb?q=a+b#offers";
const local = "http://localhost:5173" + suffix;
const click = { ...target, action: "openEdge", url: local };

NodeTest.test(
  "web click and CLI share only their own thread's preview with Host Access off",
  async (t) => {
    const { host, control, refresh } = setup(t);
    await refresh();
    const { receive, sent } = host.relays[0];
    const { signal } = new AbortController();
    NodeAssert.equal((await control(click, signal)).code, 503);
    receive({ type: "ready" });
    const state = await control(target, signal);
    NodeAssert.equal(state.value.edgePreview, true);
    NodeAssert.equal(state.value.enabled, false);
    const before = sent.length;
    const opening = control(click, signal);
    const [watch] = host.tunnels;
    NodeAssert.equal(watch.owner, "39200d1e8a8dbbb6d7bcea51e02b99f0");
    NodeAssert.equal(watch.port, 5173);
    const started = NodeEvents.once(host.commands, "start");
    watch.child.stdout.write("42:40000:12345\n");
    const [job] = await started;
    const origin = new URL(job.args[2]).origin;
    NodeAssert.match(origin, /^http:\/\/[a-f0-9]{32}\.localhost:\d+$/);
    NodeAssert.deepEqual(job.args, [
      NodeOS.homedir() + "/.local/bin/browse",
      "navigate",
      origin + suffix,
      "--keepVisible",
    ]);
    job.stdout.write("private output");
    job.emit("close", 0);
    NodeAssert.deepEqual(await opening, { code: 200, value: { opened: true } });
    NodeAssert.equal(sent.length, before);
    NodeAssert.deepEqual(await control(target, signal), state);
    receive(command);
    NodeAssert.equal(sent.at(-1).code, 126);

    for (const threadId of ["thread", "child"]) {
      const next = NodeEvents.once(host.commands, "start");
      receive({
        ...browse,
        threadId,
        args: ["tabs", "new", "--json", JSON.stringify({ url: local })],
      });
      if (threadId === "child") {
        const other = host.tunnels[1];
        NodeAssert.notEqual(other.owner, watch.owner);
        NodeAssert.equal(other.port, watch.port);
        other.child.stdout.write("43:40001:12346\n");
      }
      const [tab] = await next;
      const { url } = JSON.parse(tab.args[3]);
      NodeAssert.equal(url.endsWith(suffix), true);
      NodeAssert.equal(new URL(url).origin === origin, threadId === "thread");
      tab.emit("close", 0);
      NodeAssert.equal(sent.at(-1).code, 0);
    }
    NodeAssert.equal(host.tunnels.length, 2);
  },
);

NodeTest.test(
  "the web action cannot open arbitrary URLs, supply commands or change a grant",
  async (t) => {
    const { host, control, refresh } = setup(t);
    await refresh();
    const { receive, sent } = host.relays[0];
    receive({ type: "ready" });
    const { signal } = new AbortController();
    const state = await control(target, signal);
    for (const url of [
      null,
      {},
      "about:blank",
      "https://localhost:5173",
      "http://localhost.example:5173",
      "http://user@localhost:5173",
      "http://127.0.0.1:0",
      "http://app.localhost:5173",
      "file:///tmp/app",
      "http://[::1]:5173/\\path",
    ])
      NodeAssert.equal((await control({ ...click, url }, signal)).code, 400);
    for (const extra of [
      { action: "exec" },
      { args: ["status"] },
      { enabled: true, expected: state.value.revision },
    ])
      NodeAssert.equal((await control({ ...click, ...extra }, signal)).code, 400);
    NodeAssert.deepEqual(await control(target, signal), state);
    NodeAssert.equal(host.jobs.length + host.tunnels.length, 0);
    NodeAssert.ok(!sent.some((msg) => msg.type === "set"));
  },
);

NodeTest.test(
  "unavailable and cancelled local navigations never fall back to the host",
  async (t) => {
    const { host, control, refresh } = setup(t);
    await refresh();
    const { receive, sent, relay } = host.relays[0];
    receive({ type: "ready" });
    const cli = { ...browse, args: ["navigate", local] };
    receive(cli);
    const client = new AbortController();
    const opening = control(click, client.signal);
    receive({ type: "cancel", id: browse.id });
    NodeAssert.equal(sent.at(-1).code, 126);
    NodeAssert.equal(host.tunnels[0].child.kill.mock.callCount(), 0);
    client.abort();
    NodeAssert.equal((await opening).code, 503);
    NodeAssert.equal(host.tunnels[0].child.kill.mock.callCount(), 1);
    receive(cli);
    const failed = NodeEvents.once(relay.stdin, "data");
    host.tunnels[1].child.emit("exit", 1);
    await failed;
    NodeAssert.equal(sent.at(-1).code, 1);
    NodeAssert.match(sent.at(-1).error, /No running HTTP app/);
    NodeAssert.equal(host.jobs.length, 0);

    const started = NodeEvents.once(host.commands, "start");
    const pending = control(click, new AbortController().signal);
    host.tunnels[2].child.stdout.write("42:40000:12345\n");
    const [job] = await started;
    host.tunnels[2].child.emit("exit", 1);
    job.emit("close", 0);
    NodeAssert.equal((await pending).code, 503);
    NodeAssert.equal(job.kill.mock.callCount(), 1);
  },
);
