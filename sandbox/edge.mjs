import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

const success = (text) => ({ code: 0, out: Buffer.from(text).toString("base64") });
const failure = (error) => ({ code: 1, out: "", error });
const unavailable = () => failure("No running HTTP app on that port in this session.");

function allowed(req, route, upgrade) {
  const h = req.headers;
  const read = !upgrade && (req.method === "GET" || req.method === "HEAD");
  const site = h["sec-fetch-site"];
  if (
    req.headersDistinct.host?.length !== 1 ||
    h.host !== route.host ||
    !/^\/(?!\/)[!-~]*$/.test(req.url) ||
    (h.origin !== undefined && h.origin !== route.origin)
  )
    return false;
  if (site !== undefined && site !== "same-origin" && !(read && site === "none")) {
    return (
      !upgrade &&
      req.method === "GET" &&
      (site === "cross-site" || site === "same-site") &&
      h["sec-fetch-mode"] === "navigate" &&
      h["sec-fetch-dest"] === "document" &&
      h["sec-fetch-user"] === "?1"
    );
  }
  if (
    upgrade &&
    (req.method !== "GET" ||
      h.upgrade?.toLowerCase() !== "websocket" ||
      h["sec-websocket-version"] !== "13" ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(h["sec-websocket-key"]))
  )
    return false;
  if (read) return true;
  return (
    h.origin === route.origin &&
    ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(req.method)
  );
}

function headersFor(headers) {
  const skip = new Set([
    "connection",
    "proxy-connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "expect",
    "te",
    "trailer",
    "proxy-authenticate",
    "proxy-authorization",
    "forwarded",
    ...(headers.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((key) => key.trim()),
  ]);
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => !skip.has(key) && !key.startsWith("x-forwarded-")),
  );
}

// Match the entire authority and keep the original path, query and fragment bytes.
function replaceOrigin(value, from, to) {
  if (!value.startsWith(from)) return value;
  const suffix = value.slice(from.length);
  return suffix === "" || /^[/?#]/.test(suffix) ? to + suffix : value;
}

function stop(child) {
  child.stdin.destroy();
  child.stdout.destroy();
  if (!child.killed && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
}

function proxy(route, spawn, req, res, head) {
  const client = req.socket;
  const upgrade = !res;
  let switched = false;
  function reject(code) {
    if (switched || res?.headersSent) return client.destroy();
    if (res) return res.writeHead(code, { connection: "close" }).end();
    client.end(
      "HTTP/1.1 " + code + " " + NodeHttp.STATUS_CODES[code] + "\r\nConnection: close\r\n\r\n",
    );
  }
  if (!allowed(req, route, upgrade)) return reject(403);
  let child;
  try {
    child = spawn(route);
  } catch {
    return reject(503);
  }

  let closed = false;
  const timer = setTimeout(fail, 30000);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    stop(child);
  }
  function fail() {
    if (closed) return;
    close();
    reject(502);
  }
  (res ?? client).once("close", close);
  req.once("error", fail);
  child.once("error", fail);
  const pipe = NodeStream.Duplex.from({ readable: child.stdout, writable: child.stdin });
  pipe.on("error", fail);
  child.stdin.write(route.pin + "\n");
  const headers = headersFor(req.headers);
  headers.host = "127.0.0.1:" + route.port;
  const localOrigin = "http://" + headers.host;
  if (headers.origin !== undefined) headers.origin = localOrigin;
  if (headers.referer) headers.referer = replaceOrigin(headers.referer, route.origin, localOrigin);
  headers.connection = upgrade ? "Upgrade" : "close";
  if (upgrade) headers.upgrade = "websocket";
  const outgoing = NodeHttp.request({
    createConnection: () => pipe,
    method: req.method,
    path: req.url,
    headers,
  });
  outgoing.on("error", fail);
  outgoing.on("response", (reply) => {
    clearTimeout(timer);
    if (upgrade || reply.statusCode < 200 || reply.statusCode > 599) return fail();
    reply.on("error", fail);
    const responseHeaders = headersFor(reply.headers);
    if (reply.statusCode >= 300 && reply.statusCode < 400 && responseHeaders.location) {
      responseHeaders.location = replaceOrigin(responseHeaders.location, localOrigin, route.origin);
    }
    responseHeaders["referrer-policy"] = "same-origin";
    res.writeHead(reply.statusCode, responseHeaders);
    reply.pipe(res);
  });
  outgoing.on("upgrade", (reply, upstream, first) => {
    clearTimeout(timer);
    if (
      !upgrade ||
      reply.statusCode !== 101 ||
      reply.headers.upgrade?.toLowerCase() !== "websocket"
    )
      return fail();
    const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
    for (const [key, value] of Object.entries(headersFor(reply.headers))) {
      for (const entry of [value].flat()) lines.push(key + ": " + entry);
    }
    switched = true;
    client.write(lines.join("\r\n") + "\r\n\r\n");
    if (first.length) client.write(first);
    if (head.length) upstream.write(head);
    upstream.once("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  if (upgrade) outgoing.end();
  else req.pipe(outgoing);
}

// openTunnel(owner, port) spawns only the pinned guest helper, with piped stdin/stdout.
export function createEdge({ openTunnel }) {
  const routes = new Set();
  const children = new Set();

  function spawn(route) {
    if (route.abort.signal.aborted || children.size >= 96 || route.children.size >= 25)
      throw new Error("Preview busy");
    const child = openTunnel(route.owner, route.port);
    children.add(child);
    route.children.add(child);
    child.once("close", () => {
      children.delete(child);
      route.children.delete(child);
    });
    return child;
  }

  function drop(route) {
    if (!routes.delete(route)) return;
    route.abort.abort();
    route.server.close();
    for (const client of route.clients) client.destroy();
    for (const child of route.children) stop(child);
  }

  async function open(route) {
    const { server, abort } = route;
    const timeout = setTimeout(() => drop(route), 10000);
    try {
      const watch = spawn(route);
      route.pin = await new Promise((resolve, reject) => {
        const lost = () => {
          reject(new Error("Preview unavailable"));
          drop(route);
        };
        abort.signal.addEventListener("abort", lost, { once: true });
        watch.once("error", lost);
        watch.once("exit", lost);
        watch.stdin.once("error", lost);
        watch.stdout.once("error", lost);
        watch.stdout.once("end", lost);
        watch.stdout.once("close", lost);
        let line = "";
        watch.stdout.on("data", (chunk) => {
          line += chunk.toString();
          if (line.length > 64) return lost();
          if (!line.includes("\n")) return;
          if (!/^[0-9]+:[0-9]+:[0-9]+\n$/.test(line)) return lost();
          resolve(line.trimEnd());
        });
        watch.stdin.write("watch\n");
      });
      abort.signal.throwIfAborted();
      server.maxConnections = 32;
      server.maxHeadersCount = 0;
      server.setTimeout(300000);
      server.on("connection", (client) => {
        route.clients.add(client);
        client.once("close", () => route.clients.delete(client));
        client.on("error", () => client.destroy());
      });
      server.on("request", (req, res) => proxy(route, spawn, req, res));
      server.on("upgrade", (req, socket, head) => proxy(route, spawn, req, null, head));
      server.on("error", () => drop(route));
      server.listen({ host: "127.0.0.1", port: 0, signal: abort.signal });
      await NodeEvents.once(server, "listening", { signal: abort.signal });
      abort.signal.throwIfAborted();
      route.host =
        NodeCrypto.randomBytes(16).toString("hex") + ".localhost:" + server.address().port;
      route.origin = "http://" + route.host;
      return { ...success(route.origin + "/\n"), origin: route.origin, signal: abort.signal };
    } catch {
      drop(route);
      return unavailable();
    } finally {
      clearTimeout(timeout);
    }
  }

  // A cancelled cold open should release its watch unless another caller still needs it.
  async function waitForOpen(route, signal) {
    route.waiters++;
    function release() {
      if (--route.waiters === 0 && !route.origin) drop(route);
    }
    signal?.addEventListener("abort", release, { once: true });
    try {
      return await route.ready;
    } finally {
      signal?.removeEventListener("abort", release);
      if (!signal?.aborted) release();
    }
  }

  async function handle({ threadId, owner, action, port }, signal) {
    if (
      typeof owner !== "string" ||
      !/^[0-9a-f]{32}$/.test(owner) ||
      typeof threadId !== "string" ||
      !threadId ||
      threadId.length > 512
    )
      return failure("Invalid preview session.");
    const own = [...routes].filter((route) => route.owner === owner && route.threadId === threadId);
    if (action === "list" && port == null)
      return success(
        own
          .filter((route) => route.origin)
          .sort((a, b) => a.port - b.port)
          .map((route) => route.port + "\t" + route.origin + "/\n")
          .join(""),
      );
    if (!Number.isInteger(port) || port < 1 || port > 65535 || [5737, 19814, 19824].includes(port))
      return failure("Invalid preview port.");
    const existing = own.find((route) => route.port === port);
    if (action === "close") {
      if (!existing) return failure("No preview on that port in this session.");
      drop(existing);
      return success("Closed preview on port " + port + ".\n");
    }
    if (action !== "open") return failure("Invalid preview operation.");
    if (signal?.aborted) return unavailable();
    if (existing) return waitForOpen(existing, signal);
    if (own.length >= 8 || routes.size >= 32) return failure("Close an unused preview first.");
    const route = {
      owner,
      port,
      threadId,
      abort: new AbortController(),
      waiters: 0,
      children: new Set(),
      clients: new Set(),
      server: NodeHttp.createServer({ headersTimeout: 10000, requestTimeout: 60000 }),
    };
    routes.add(route);
    route.ready = open(route);
    return waitForOpen(route, signal);
  }

  function revoke(threadId) {
    for (const route of routes) if (route.threadId === threadId) drop(route);
  }
  function reset() {
    for (const route of routes) drop(route);
  }
  return { handle, revoke, reset, close: reset };
}
