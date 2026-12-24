// Manual only, in an enrolled session with Agent Edge running: node sandbox/test/edge-live.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeUtil from "node:util";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
async function run(command, ...args) {
  try {
    const call = exec(command, args, { timeout: 8000, killSignal: "SIGKILL" });
    call.child.stdin.end();
    return (await call).stdout.trim();
  } catch {
    // execFile errors include browser output and the route URL.
    throw new Error(`${command} ${args[0]} failed or timed out`);
  }
}

function parse(output) {
  try {
    return JSON.parse(output);
  } catch {
    throw new Error("Invalid CLI JSON");
  }
}

async function checkHost() {
  NodeAssert.ok((await run("host", "status")) === "OFF", "Host access must be OFF");
}

async function hasRoute(port) {
  const routes = await run("t3-env", "edge", "--list");
  return routes.split("\n").some((line) => line.startsWith(port + "\t"));
}

async function closeRoute(port) {
  if (await hasRoute(port)) await run("t3-env", "edge", "--close", port);
}

await checkHost();
const path = "/edge/form?item=a%2Fb&view=full";
const marker = NodeCrypto.randomUUID();
const receipt = NodeCrypto.randomUUID();
const server = NodeHttp.createServer(async (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" && req.url === path) {
    res.end(`<h1>${marker}</h1><form method="post">
      <button name="marker" value="${marker}">Send marker</button></form>`);
    return;
  }
  if (
    req.method === "POST" &&
    req.url === path &&
    /\bEdg\//.test(req.headers["user-agent"]) &&
    (await NodeStreamConsumers.text(req).catch(() => "")) === `marker=${marker}`
  ) {
    res.end(`<h1>${receipt}</h1>`);
    return;
  }
  res.writeHead(404).end();
});

server.listen(0, "127.0.0.1");
await NodeEvents.once(server, "listening");
const port = String(server.address().port);
try {
  NodeAssert.ok(!(await hasRoute(port)), "Test port already has an Edge route");
  let tab;
  try {
    const url = `http://localhost:${port}${path}`;
    const opened = parse(await run("browse", "navigate", url, "--keepVisible"));
    NodeAssert.ok(Number.isSafeInteger(opened?.tab) && opened.tab > 0, "Expected a new tab id");
    tab = String(opened.tab);
    NodeAssert.ok(await hasRoute(port), "Navigation did not create an Edge route");
    const page = await run("browse", "snapshot", "--tab", tab);
    NodeAssert.ok(page.includes(marker), "Missing app marker");
    const ref = page.match(/button "Send marker" \[ref=(e\d+)\]/)?.[1];
    NodeAssert.ok(ref, "Missing submit button");
    await run("browse", "click", ref, "--tab", tab);
    const result = await run("browse", "snapshot", "--tab", tab);
    NodeAssert.ok(result.includes(receipt), "Missing Edge POST receipt");
  } finally {
    const [closeTab, routeCleanup] = await Promise.allSettled([
      tab && run("browse", "tabs", "close", "--tab", tab),
      closeRoute(port),
    ]);
    NodeAssert.ok(closeTab.status === "fulfilled", "Could not close the test tab");
    NodeAssert.ok(routeCleanup.status === "fulfilled", "Could not close the Edge route");
  }
  NodeAssert.ok(!(await hasRoute(port)), "Edge route still listed after close");
} finally {
  server.close();
  server.closeAllConnections();
  await checkHost();
}
console.log("Agent Edge GET and form POST passed with Host access OFF.");
