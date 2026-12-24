import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";
import { browseRequest, openEdgeRequest } from "./browse.mjs";
import { SessionGrants } from "./grants.mjs";

class ProbeError extends Error {}

export async function inspectMachine(orb, machine, machineId) {
  // Keep the first probe alive for its full budget. Race a second read if it
  // stalls, or retry on command failure. Validate the first returned data once.
  async function probe(args) {
    const abort = new AbortController();
    const request = async (ms) => orb(args, ms, abort.signal);
    const deadline = performance.now() + 4000;
    const first = request(4000);
    const retry = Promise.withResolvers();
    first.catch(retry.resolve);
    const timer = setTimeout(retry.resolve, 2000);
    try {
      return await Promise.any([
        first,
        retry.promise.then(() => {
          const left = Math.floor(deadline - performance.now());
          if (left <= 0) throw new Error("Probe deadline elapsed");
          return request(left);
        }),
      ]);
    } catch {
      throw new ProbeError("orb " + args[0] + " unavailable");
    } finally {
      clearTimeout(timer);
      abort.abort();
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

export function createBridge({
  inspect,
  openRelay,
  sample,
  startCommand,
  edge,
  report = () => {},
}) {
  const grants = new SessionGrants();
  const calls = new Map();
  const pending = new Map();
  let online = false;
  let generation = 0;
  let connection;
  let outage;
  function reportOutage(reason) {
    if (stopped || reason === outage) return;
    outage = reason;
    report(reason);
  }
  function unavailable(reason) {
    if (connection) connection.disconnect(reason);
    else reportOutage(reason);
  }
  const send = (msg) => connection?.write(msg) ?? true;
  const reply = (id, fields) => send({ type: "reply", id, ...fields });
  function finish(id, call, result) {
    if (calls.get(id) !== call) return;
    calls.delete(id);
    call.cleanup?.();
    if (call.web)
      call.web(result.code === 0 ? { code: 200, value: { opened: true } } : { code: 503 });
    else reply(id, result);
  }
  function cancel(id) {
    const call = calls.get(id);
    if (!call) return;
    const error =
      call.op === "exec"
        ? "Host access revoked or client disconnected."
        : "Agent Edge call cancelled.";
    finish(id, call, { code: 126, error });
    call.stop?.();
  }
  function revoke(threadId, sessionEnded = false) {
    const changed = grants.revoke(threadId);
    if (sessionEnded) edge.revoke(threadId);
    for (const [id, job] of calls)
      if (job.threadId === threadId && (sessionEnded || job.op === "exec")) cancel(id);
    return changed;
  }
  function reset() {
    generation++;
    online = false;
    grants.reset();
    edge.reset();
    for (const id of calls.keys()) cancel(id);
    for (const item of pending.values()) item.done(false);
  }
  async function preview(id, call, action, port, navigate) {
    const { threadId } = call;
    const pendingOpen = new AbortController();
    call.stop = () => pendingOpen.abort();
    calls.set(id, call);
    // The guest CLI has an eight-second first-reply budget, shorter than a cold open.
    if (navigate && !call.web) reply(id, {});
    try {
      const owner = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32);
      const { code, out, error, origin, signal } = await edge.handle(
        { threadId, owner, action, port },
        pendingOpen.signal,
      );
      if (calls.get(id) !== call) return;
      if (!navigate || code !== 0) return finish(id, call, { code, out, error });
      signal.throwIfAborted();
      const lost = () => cancel(id);
      signal.addEventListener("abort", lost, { once: true });
      call.cleanup = () => signal.removeEventListener("abort", lost);
      run(id, call, navigate(origin), "");
    } catch {
      finish(id, call, { code: 1, out: "", error: "Preview unavailable." });
    }
  }

  async function control(body, signal) {
    const { threadId, enabled, expected, action, url } = body;
    if (action === undefined) return access(threadId, enabled, expected, () => signal.aborted);
    if (
      action !== "openEdge" ||
      Object.keys(body).some((key) => !["threadId", "environmentId", "action", "url"].includes(key))
    )
      return { code: 400 };
    const request = openEdgeRequest(url);
    if (!request) return { code: 400 };
    if (!online || signal.aborted) return { code: 503 };
    if (calls.size >= 32) return { code: 429 };
    const id = Symbol();
    const { promise, resolve } = Promise.withResolvers();
    const abort = () => cancel(id);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 20000);
    try {
      void preview(
        id,
        { threadId, op: "browse", web: resolve },
        "open",
        request.port,
        request.navigate,
      );
      return await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  function launch(msg) {
    const { id, threadId, op } = msg;
    if (
      !online ||
      typeof threadId !== "string" ||
      !threadId.trim() ||
      typeof id !== "string" ||
      !id
    )
      return reply(id, { code: 126, error: "No authenticated T3 session." });
    if (op === "status")
      return reply(id, {
        code: 0,
        out: Buffer.from(grants.status(threadId).enabled ? "ON\n" : "OFF\n").toString("base64"),
      });
    if (op !== "exec" && op !== "browse" && op !== "edge")
      return reply(id, { code: 126, error: "Unknown bridge operation." });
    if (op === "exec" && !grants.status(threadId).enabled)
      return reply(id, { code: 126, error: "Host access OFF. Continue in Linux." });
    if (calls.has(id) || calls.size >= 32)
      return reply(id, { code: 125, error: "Invalid arguments or too many commands." });
    const call = { threadId, op };
    if (op === "edge") return preview(id, call, msg.action, msg.port);
    let { args, input } = msg;
    if (op === "browse") {
      const request = input == null && browseRequest(args);
      if (!request)
        return reply(id, {
          code: 2,
          error: "browse: Unsupported command or arguments. Run browse --help.",
        });
      if (request.help)
        return reply(id, { code: 0, out: Buffer.from(request.help).toString("base64") });
      if (request.navigate) return preview(id, call, "open", request.port, request.navigate);
      args = request.args;
      input = "";
    } else if (
      !Array.isArray(args) ||
      !args[0] ||
      !args.every((a) => typeof a === "string" && !a.includes("\0")) ||
      typeof input !== "string" ||
      input.length > 11200000
    )
      return reply(id, { code: 125, error: "Invalid arguments or too many commands." });
    calls.set(id, call);
    reply(id, {});
    run(id, call, args, input);
  }

  function run(id, call, args, input) {
    if (calls.get(id) !== call) return;
    let operation;
    try {
      operation = startCommand(args);
    } catch {
      return finish(id, call, { code: 127, error: "Host command failed to start." });
    }
    const { child, stop } = operation;
    call.stop = stop;
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(input, "base64"));
    for (const stream of [child.stdout, child.stderr]) {
      if (call.web) {
        stream.resume();
        continue;
      }
      stream.on("data", (chunk) => {
        if (calls.get(id) !== call) return;
        if (!reply(id, { out: chunk.toString("base64"), stderr: stream === child.stderr })) {
          stream.pause();
          connection?.input.once("drain", () => stream.resume());
        }
      });
    }
    child.once("error", () => {
      finish(id, call, { code: 127, error: "Host command failed to start." });
    });
    child.once("close", (code) => {
      finish(id, call, { code: code ?? 128 });
    });
  }

  function connectRelay() {
    const relay = openRelay();
    const lines = NodeReadline.createInterface({ input: relay.stdout });
    function disconnect(reason) {
      if (connection?.input !== relay.stdin) return;
      connection = undefined;
      reset();
      lines.close();
      relay.stdin.destroy();
      relay.kill();
      reportOutage(typeof reason === "string" ? reason : "relay disconnected");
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
        if (outage) report("connection restored");
        outage = undefined;
        break;
      case "offline":
        reset();
        break;
      case "state":
        pending.get(msg.id)?.done(msg.accepted === true);
        break;
      case "revoke":
        // The server stopped this session. The Host Access switch only revokes exec.
        revoke(msg.threadId, true);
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
  let stale = false;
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
        unavailable("machine stopped");
        return;
      }
      if (previous !== generation) return;
      if (!connection) connectRelay();
    } catch (error) {
      unavailable(error instanceof ProbeError ? error.message : "machine verification failed");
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
      if (generation === current) {
        send({ type: "metrics", value });
        if (stale) report("metrics restored");
        stale = false;
      }
    } catch {
      // The guest expires the last successful sample.
      if (generation === current && !stale) {
        stale = true;
        report("metrics unavailable");
      }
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
    if (enabled === undefined) return { code: 200, value: { ...status(), edgePreview: true } };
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

  return { refresh, stop, access, control };
}
