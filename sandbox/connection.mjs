import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";
import { SessionGrants } from "./grants.mjs";

export async function inspectMachine(orb, machine, machineId) {
  // Split each four-second probe budget. Only timeouts get a second
  // attempt. A returned record or mount list must pass validation immediately.
  async function probe(args) {
    try {
      return await orb(args, 2000);
    } catch (error) {
      if (!error?.killed || error.signal !== "SIGKILL") throw error;
      return orb(args, 2000);
    }
  }
  const obj = JSON.parse(await probe(["info", "-f", "json", machineId]));
  const { config, state, name, id } = obj.record;
  NodeAssert.equal(name, machine);
  NodeAssert.equal(id, machineId);
  NodeAssert.equal(config.isolated, true);
  NodeAssert.equal(config.isolate_network, true);
  NodeAssert.equal(config.forward_ssh_agent, false);
  NodeAssert.equal((await probe(["config", "get", "machine." + machine + ".mounts"])).trim(), "");
  return state === "running" ? obj : null;
}

export function createBridge({ inspect, openRelay, sample, startCommand }) {
  const grants = new SessionGrants();
  const calls = new Map();
  const pending = new Map();
  let online = false;
  let generation = 0;
  let connection;
  const send = (msg) => connection?.write(msg) ?? true;
  const reply = (id, fields) => send({ type: "reply", id, ...fields });
  function cancel(id) {
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    call.stop();
    reply(id, { code: 126, error: "Host access revoked or client disconnected." });
  }
  function revoke(threadId) {
    const changed = grants.revoke(threadId);
    for (const [id, job] of calls) if (job.threadId === threadId) cancel(id);
    return changed;
  }
  function reset() {
    generation++;
    online = false;
    grants.reset();
    for (const id of calls.keys()) cancel(id);
    for (const item of pending.values()) item.done(false);
  }
  function launch({ id, threadId, op, args, input }) {
    const allowed = online && grants.status(threadId).enabled;
    if (op === "status")
      return reply(id, {
        code: 0,
        out: Buffer.from(allowed ? "ON\n" : "OFF\n").toString("base64"),
      });
    if (!allowed || op !== "exec")
      return reply(id, { code: 126, error: "Host access OFF. Continue in Linux." });
    if (
      !Array.isArray(args) ||
      !args[0] ||
      !args.every((a) => typeof a === "string" && !a.includes("\0")) ||
      typeof input !== "string" ||
      input.length > 11200000 ||
      calls.has(id) ||
      calls.size >= 32
    )
      return reply(id, { code: 125, error: "Invalid arguments or too many commands." });
    let operation;
    try {
      operation = startCommand(args);
    } catch {
      return reply(id, { code: 127, error: "Host command failed to start." });
    }
    const { child, stop } = operation;
    const call = { threadId, stop };
    calls.set(id, call);
    reply(id, {});
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(input, "base64"));
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        if (calls.get(id) !== call) return;
        if (!reply(id, { out: chunk.toString("base64"), stderr: stream === child.stderr })) {
          stream.pause();
          connection?.input.once("drain", () => stream.resume());
        }
      });
    }
    child.once("error", () => {
      if (calls.get(id) === call && calls.delete(id))
        reply(id, { code: 127, error: "Host command failed to start." });
    });
    child.once("close", (code) => {
      if (calls.get(id) === call && calls.delete(id)) reply(id, { code: code ?? 128 });
    });
  }

  function connectRelay() {
    const relay = openRelay();
    const lines = NodeReadline.createInterface({ input: relay.stdout });
    function disconnect() {
      if (connection?.input !== relay.stdin) return;
      connection = undefined;
      reset();
      lines.close();
      relay.stdin.destroy();
      relay.kill();
    }
    function write(msg) {
      try {
        return relay.stdin.write(JSON.stringify(msg) + "\n");
      } catch {
        disconnect();
        return false;
      }
    }
    connection = { input: relay.stdin, write, disconnect };
    lines.on("line", (line) => {
      if (connection?.input !== relay.stdin) return;
      try {
        receive(JSON.parse(line));
      } catch {
        disconnect();
      }
    });
    lines.on("error", disconnect);
    lines.once("close", disconnect);
    relay.stdout.once("close", disconnect);
    relay.once("exit", disconnect);
    relay.on("error", disconnect);
    relay.stdin.on("error", disconnect);
    relay.stdin.once("close", disconnect);
  }

  function receive(msg) {
    switch (msg.type) {
      case "ready":
        reset();
        online = true;
        break;
      case "offline":
        reset();
        break;
      case "state":
        pending.get(msg.id)?.done(msg.accepted === true);
        break;
      case "revoke":
        revoke(msg.threadId);
        break;
      case "request":
        launch(msg);
        break;
      case "cancel":
        cancel(msg.id);
        break;
    }
  }

  let checking = false;
  let sampling = false;
  let stopped = false;

  async function refresh() {
    if (checking || stopped) return;
    checking = true;
    const previous = generation;
    let obj;
    try {
      obj = await inspect();
      if (stopped) return;
      if (!obj) {
        connection?.disconnect();
        return;
      }
      if (previous !== generation) return;
      if (!connection) connectRelay();
    } catch {
      connection?.disconnect();
      return;
    } finally {
      checking = false;
    }

    // A slow sample must never delay the next trust check or cross a session boundary.
    if (sampling) return;
    sampling = true;
    const current = generation;
    try {
      const value = await sample(obj);
      if (generation === current) send({ type: "metrics", value });
    } catch {
      // The guest expires the last successful sample.
    } finally {
      sampling = false;
    }
  }

  function stop() {
    stopped = true;
    connection?.disconnect();
  }

  async function access(threadId, enabled, expected, isClosed) {
    if (!online) return { code: 503 };
    const status = () => grants.status(threadId);
    if (enabled === undefined) return { code: 200, value: status() };
    const token = enabled ? grants.begin(threadId, expected) : null;
    if (enabled && !token) return { code: status().retryMs ? 429 : 409, value: status() };
    if (!enabled) {
      const changed = revoke(threadId);
      if (!changed) return { code: 200, value: status() };
    }
    const id = NodeCrypto.randomUUID();
    const ok = await new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => done(false), 4000);
      pending.set(id, { threadId, done });
      send({ type: "set", threadId, id, enabled });
    });
    if (enabled && (!ok || !online || isClosed() || !grants.complete(threadId, token))) {
      if (status().revision === token) {
        revoke(threadId);
        send({ type: "set", threadId, id: NodeCrypto.randomUUID(), enabled: false });
      }
      return { code: 409, value: status() };
    }
    return { code: 200, value: status() };
  }

  return { refresh, stop, access };
}
