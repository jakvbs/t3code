import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import { startCommand } from "./command.mjs";
import { createBridge, inspectMachine } from "./connection.mjs";
import { createEdge } from "./edge.mjs";

const profile = JSON.parse(NodeFS.readFileSync(new URL("./profile.json", import.meta.url), "utf8"));
const machine = profile.name;
const machineId = process.argv[2];
// oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone launchd entrypoint ships without the Linux Effect runtime.
NodeAssert.equal(NodeOS.platform(), "darwin");
NodeAssert.match(machineId, /^[A-Z0-9]{26}$/);
const orb = NodeOS.homedir() + "/.orbstack/bin/orb";
process.title = "T3 Host Bridge " + machine;

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const run = async (bin, args, timeout = 4000, signal) =>
  (await exec(bin, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", signal })).stdout;
const inspect = () =>
  inspectMachine((args, timeout, signal) => run(orb, args, timeout, signal), machine, machineId);

const cpu = () =>
  NodeOS.cpus().reduce(
    ({ all, idle }, { times }) => ({
      all: all + Object.values(times).reduce((a, b) => a + b, 0),
      idle: idle + times.idle,
    }),
    { all: 0, idle: 0 },
  );
let prior;
async function sample(obj) {
  prior ??= cpu();
  const stats = await run("/usr/bin/vm_stat", []);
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
  const disk = await NodeFS.promises.statfs(NodeOS.homedir());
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
const { owner, origin } = await (async () => {
  const net = JSON.parse(await run("/usr/local/bin/tailscale", ["status", "--json"]));
  NodeAssert.equal(net.BackendState, "Running");
  const dns = net.Self.DNSName.replace(/\.$/, "");
  NodeAssert.match(dns, /^[a-z0-9-]+[.][a-z0-9-]+[.]ts[.]net$/i);
  const login = net.User[net.Self.UserID]?.LoginName;
  NodeAssert.ok(login);
  return { owner: login, origin: "https://" + dns };
})();
// Boot only the enrolled machine, never a new guest reusing its name.
if (!(await inspect())) await run(orb, ["start", machineId], 60000);
NodeAssert.ok(await inspect(), "Expected the provisioned isolated machine");
await run(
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

function guestPython(...args) {
  return NodeChildProcess.spawn(
    orb,
    ["run", "-m", machineId, "-u", "root", "-w", "/", "/usr/bin/python3", "-I", ...args],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
}

const openRelay = () => guestPython("/opt/t3/relay.py");
const edge = createEdge({
  openTunnel: (scopeOwner, port) =>
    guestPython("-B", "/opt/t3/workspaces/edge.py", scopeOwner, String(port)),
});
const bridge = createBridge({
  inspect,
  openRelay,
  sample,
  startCommand,
  edge,
  report: (reason) => console.warn("T3 Host Bridge", reason),
});
function stop() {
  bridge.stop();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
void bridge.refresh();
setInterval(bridge.refresh, 4000);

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
    const request = JSON.parse(body);
    const { threadId, enabled, environmentId } = request;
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
    if (res.destroyed) return;
    const client = new AbortController();
    res.once("close", () => client.abort());
    const { code, value } = await bridge.control(request, client.signal);
    if (res.destroyed) return;
    return finish(code, value);
  } catch {
    return finish(503);
  }
});
server.listen(5743, "127.0.0.1");
