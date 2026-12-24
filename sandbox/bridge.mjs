import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import { startCommand } from "./command.mjs";
import { SessionGrants } from "./grants.mjs";
const profile = JSON.parse(NodeFS.readFileSync(new URL("./profile.json", import.meta.url), "utf8"));
const machine = profile.name;
const machineId = process.argv[2];
// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone launchd entrypoint ships without the Linux Effect runtime.
NodeAssert.equal(NodeOS.platform(), "darwin");
NodeAssert.match(machineId, /^[A-Z0-9]{26}$/);
const orb = NodeOS.homedir() + "/.orbstack/bin/orb";
process.title = "T3 Host Bridge " + machine;
const run = (bin, args, timeout = 4000) =>
  NodeChildProcess.execFileSync(bin, args, { encoding: "utf8", timeout });
const cpu = () =>
  NodeOS.cpus().reduce(
    ({ all, idle }, { times }) => ({
      all: all + Object.values(times).reduce((a, b) => a + b, 0),
      idle: idle + times.idle,
    }),
    { all: 0, idle: 0 },
  );
let prior = cpu();
const info = () => {
  const obj = JSON.parse(run(orb, ["info", "-f", "json", machineId]));
  const { config, state, name } = obj.record;
  NodeAssert.equal(name, machine);
  NodeAssert.equal(obj.record.id, machineId);
  NodeAssert.equal(config.isolated, true);
  NodeAssert.equal(config.isolate_network, true);
  NodeAssert.equal(config.forward_ssh_agent, false);
  return state === "running" ? obj : null;
};
function verifyMounts() {
  NodeAssert.equal(run(orb, ["config", "get", "machine." + machine + ".mounts"]).trim(), "");
}
function sample(obj) {
  const stats = run("/usr/bin/vm_stat", []);
  const pageBytes = Number(stats.match(/page size of (\d+)/)[1]);
  const available =
    pageBytes *
    ["free", "inactive", "speculative"].reduce(
      (sum, k) => sum + Number(stats.match(new RegExp("Pages " + k + ":\\s+(\\d+)"))[1]),
      0,
    );
  const now = cpu();
  const cores = NodeOS.cpus().length;
  const busy = cores * (1 - (now.idle - prior.idle) / Math.max(1, now.all - prior.all));
  prior = now;
  const disk = NodeFS.statfsSync(NodeOS.homedir());
  const snapshot = {
    sampledAt: Date.now(),
    cores,
    usedCores: Math.max(0, busy),
    memory: NodeOS.totalmem(),
    usedMemory: Math.max(0, NodeOS.totalmem() - available),
    disk: disk.blocks * disk.bsize,
    usedDisk: (disk.blocks - disk.bavail) * disk.bsize,
    sandboxDisk: obj.record.config.disk_limit_bytes,
    sandboxUsedDisk: obj.disk_size,
  };
  NodeAssert.ok(Object.values(snapshot).every((n) => Number.isFinite(n) && n >= 0));
  return snapshot;
}

// The control endpoint is exposed only under the authenticated Tailscale Serve origin.
// The VM has no route to this listener. The guest protocol has no grant operation.

const t3 = "http://127.0.0.1:5737";
const { owner, origin } = (() => {
  const net = JSON.parse(run("/usr/local/bin/tailscale", ["status", "--json"]));
  NodeAssert.equal(net.BackendState, "Running");
  const dns = net.Self.DNSName.replace(/\.$/, "");
  NodeAssert.match(dns, /^[a-z0-9-]+[.][a-z0-9-]+[.]ts[.]net$/i);
  const login = net.User[net.Self.UserID]?.LoginName;
  NodeAssert.ok(login);
  return { owner: login, origin: "https://" + dns };
})();
// Boot only the enrolled machine, never a new guest reusing its name.
if (!info()) run(orb, ["start", machineId], 60000);
NodeAssert.ok(info(), "Expected the provisioned isolated machine");
verifyMounts();
run(
  orb,
  [
    "run",
    "-m",
    machineId,
    "-u",
    "jakub",
    "-w",
    "/Users/jakub",
    "systemctl",
    "--user",
    "start",
    "t3-work.service",
  ],
  30000,
);
const grants = new SessionGrants();
const calls = new Map();
const pending = new Map();
let online = false;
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
  online = false;
  grants.reset();
  for (const id of calls.keys()) cancel(id);
  for (const item of pending.values()) item.done(false);
}
function launch({ id, threadId, op, args, input }) {
  const allowed = online && grants.status(threadId).enabled;
  if (op === "status")
    return reply(id, { code: 0, out: Buffer.from(allowed ? "ON\n" : "OFF\n").toString("base64") });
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
  calls.set(id, { threadId, stop });
  reply(id, {});
  child.stdin.on("error", () => {});
  child.stdin.end(Buffer.from(input, "base64"));
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      if (!calls.has(id)) return;
      if (!reply(id, { out: chunk.toString("base64"), stderr: stream === child.stderr })) {
        stream.pause();
        connection.input.once("drain", () => stream.resume());
      }
    });
  }
  child.once("error", () => {
    if (calls.delete(id)) reply(id, { code: 127, error: "Host command failed to start." });
  });
  child.once("close", (code) => {
    if (calls.delete(id)) reply(id, { code: code ?? 128 });
  });
}
function connectRelay() {
  const relay = NodeChildProcess.spawn(
    orb,
    ["run", "-m", machineId, "-u", "root", "-w", "/", "/usr/bin/python3", "-I", "/opt/t3/relay.py"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const write = (msg) =>
    connection?.input === relay.stdin && relay.stdin.write(JSON.stringify(msg) + "\n");
  const lines = NodeReadline.createInterface({ input: relay.stdout });
  function disconnect() {
    if (connection?.input !== relay.stdin) return;
    connection = undefined;
    reset();
    lines.close();
    relay.stdin.end();
    relay.kill();
  }
  connection = { input: relay.stdin, write, disconnect };

  lines.on("line", (line) => {
    if (connection?.input !== relay.stdin) return;
    const msg = JSON.parse(line);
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
  });
  relay.once("exit", disconnect);
  relay.once("error", disconnect);
  relay.stdin.on("error", disconnect);
}
function stop() {
  connection?.disconnect();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
function metrics() {
  let obj;
  try {
    obj = info();
    if (obj && !connection) verifyMounts();
  } catch {
    // OrbStack may be unavailable during a restart. Attach only after checking isolation.
    connection?.disconnect();
    return;
  }
  if (!obj) {
    connection?.disconnect();
    return;
  }
  if (!connection) connectRelay();
  send({ type: "metrics", value: sample(obj) });
}
metrics();
setInterval(metrics, 4000);

const server = NodeHttp.createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  const finish = (status, value = {}) => {
    res.writeHead(status);
    res.end(JSON.stringify(value));
  };
  const h = req.headers;
  if (
    req.method !== "POST" ||
    !["/api/host-access", "/"].includes(req.url) ||
    h.origin !== origin ||
    h["x-t3-host"] !== "1" ||
    h["content-type"] !== "application/json" ||
    !h.cookie ||
    h["tailscale-user-login"] !== owner ||
    (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin")
  )
    return finish(403);
  try {
    let body = "";
    for await (const part of req) {
      body += part;
      if (body.length > 4096) return finish(413);
    }
    const { threadId, enabled, expected, environmentId } = JSON.parse(body);
    if (
      typeof threadId !== "string" ||
      !/^[a-zA-Z0-9:_.%-]{1,512}$/.test(threadId) ||
      (enabled !== undefined && typeof enabled !== "boolean")
    )
      return finish(400);
    const get = async (path) =>
      (
        await fetch(t3 + path, {
          headers: { cookie: h.cookie },
          redirect: "error",
          signal: AbortSignal.timeout(2500),
        })
      ).json();
    const [session, environment] = await Promise.all([
      get("/api/auth/session"),
      get("/.well-known/t3/environment"),
    ]);
    if (
      !session.authenticated ||
      session.sessionMethod !== "browser-session-cookie" ||
      !["environment:maintain", "orchestration:operate", "terminal:operate", "access:write"].every(
        (s) => session.permissions?.includes(s),
      ) ||
      !environmentId ||
      environment.environmentId !== environmentId
    )
      return finish(403);
    if (!online) return finish(503);
    const status = () => grants.status(threadId);
    if (enabled === undefined) return finish(200, status());
    const token = enabled ? grants.begin(threadId, expected) : null;
    if (enabled && !token) return finish(status().retryMs ? 429 : 409, status());
    if (!enabled) {
      const changed = revoke(threadId);
      if (!changed) return finish(200, status());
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
    if (enabled && (!ok || !online || res.destroyed || !grants.complete(threadId, token))) {
      if (status().revision === token) {
        revoke(threadId);
        send({ type: "set", threadId, id: NodeCrypto.randomUUID(), enabled: false });
      }
      return finish(409, status());
    }
    return finish(200, status());
  } catch {
    return finish(503);
  }
});
server.listen(5743, "127.0.0.1");
