import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTest from "node:test";
import { createEdge } from "../edge.mjs";

const a = { threadId: "one", owner: "a".repeat(32) };
const b = { threadId: "two", owner: "b".repeat(32) };
const output = (reply) => Buffer.from(reply.out, "base64").toString().trim();

async function app(t, name, host, port = 0) {
  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/invalid") {
      req.socket.end("HTTP/1.1 000 Invalid\r\nConnection: close\r\n\r\n");
    } else if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: live\n\n");
    } else if (req.method === "POST") {
      req.pipe(res);
    } else {
      res.end(name + " " + req.headers.host + req.url);
    }
  });
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => socket.destroy());
    const accept = NodeCrypto.createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Accept: " +
        accept +
        "\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n",
    );
    // Unmask one small text frame and echo it with the server's own framing.
    let frame = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      frame = Buffer.concat([frame, chunk]);
      if (frame.length < 8) return;
      NodeAssert.deepEqual([...frame.subarray(0, 2)], [0x81, 0x82]);
      socket.write(Buffer.from([0x81, 2, frame[6] ^ frame[2], frame[7] ^ frame[3]]));
    });
  });
  server.listen(port, host);
  t.after(() => server.close());
  await NodeEvents.once(server, "listening");
  return server.address();
}

// Substitute only the guest process boundary. Each owner has a separate real listener.
function fixture(t, apps) {
  const watches = new Map();
  const openTunnel = t.mock.fn((owner, port) => {
    const target = apps.get(owner);
    NodeAssert.equal(port, target.port);
    let socket;
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stdin: new NodeStream.PassThrough(),
      stdout: new NodeStream.PassThrough(),
      signalCode: null,
      exitCode: null,
      kill() {
        child.killed = true;
        socket?.destroy();
        child.stdin.destroy();
        child.stdout.destroy();
        child.emit("exit");
        child.emit("close");
      },
    });
    const pin = "42:" + port + ":12345\n";
    child.stdin.once("data", (command) => {
      if (command.toString() === "watch\n") {
        watches.set(owner, child);
        child.stdout.write(pin);
        return;
      }
      NodeAssert.equal(command.toString(), pin);
      socket = NodeNet.connect(port, target.address);
      socket.on("error", () => child.kill());
      child.stdin.pipe(socket).pipe(child.stdout);
    });
    return child;
  });
  const edge = createEdge({ openTunnel });
  t.after(edge.reset);
  const handle = (session, action, port) => edge.handle({ ...session, action, port });
  return { ...edge, handle, watches, openTunnel };
}

async function request(url, path, method = "GET", headers = {}, body) {
  const req = NodeHttp.request({
    host: "127.0.0.1",
    port: url.port,
    path,
    method,
    headers: { host: url.host, ...headers },
  });
  req.end(body);
  const [res] = await NodeEvents.once(req, "response");
  if (path === "/events") return res;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return [res.statusCode, Buffer.concat(chunks).toString()];
}

const websocket = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "MDEyMzQ1Njc4OWFiY2RlZg==",
  "sec-websocket-protocol": "vite-hmr",
};

NodeTest.test(
  "two sessions on the same port isolate HTTP, streamed responses and HMR until closed",
  async (t) => {
    const first = await app(t, "a", "127.0.0.1");
    const { port } = first;
    const second = await app(t, "b", "::1", port);
    const edge = fixture(
      t,
      new Map([
        [a.owner, first],
        [b.owner, second],
      ]),
    );
    const one = new URL(output(await edge.handle(a, "open", port)));
    const two = new URL(output(await edge.handle(b, "open", port)));
    NodeAssert.match(one.href, /^http:\/\/[a-f0-9]{32}\.localhost:\d+\/$/);
    NodeAssert.notEqual(one.hostname, two.hostname);
    NodeAssert.equal(output(await edge.handle(a, "open", port)), one.href);
    NodeAssert.equal(output(await edge.handle(a, "list")), port + "\t" + one.href);
    NodeAssert.equal(output(await edge.handle({ ...b, owner: a.owner }, "list")), "");
    NodeAssert.notEqual((await edge.handle({ ...a, owner: b.owner }, "close", port)).code, 0);
    NodeAssert.equal((await request(one, "/invalid"))[0], 502);
    NodeAssert.deepEqual(await request(one, "/app.js?v=3"), [200, "a " + one.host + "/app.js?v=3"]);
    NodeAssert.deepEqual(await request(two, "/"), [200, "b " + two.host + "/"]);
    NodeAssert.deepEqual(await request(one, "/save", "POST", { origin: one.origin }, "test body"), [
      200,
      "test body",
    ]);

    const sse = await request(two, "/events");
    NodeAssert.equal((await NodeEvents.once(sse, "data"))[0].toString(), "data: live\n\n");
    const req = NodeHttp.request({
      host: "127.0.0.1",
      port: one.port,
      path: "/hmr",
      headers: { ...websocket, host: one.host, origin: one.origin },
    });
    req.end();
    const [res, socket] = await NodeEvents.once(req, "upgrade");
    NodeAssert.equal(res.headers["sec-websocket-protocol"], "vite-hmr");
    socket.write(Buffer.from([0x81, 0x82, 1, 2, 3, 4, 104 ^ 1, 105 ^ 2]));
    const [frame] = await NodeEvents.once(socket, "data");
    NodeAssert.deepEqual([...frame], [0x81, 2, 104, 105]);
    const closed = NodeEvents.once(socket, "close");
    NodeAssert.equal((await edge.handle(a, "close", port)).code, 0);
    await closed;
    NodeAssert.equal(sse.destroyed, false);
    const next = new URL(output(await edge.handle(a, "open", port)));
    NodeAssert.notEqual(next.hostname, one.hostname);
    NodeAssert.equal((await request(next, "/", "GET", { host: one.host }))[0], 403);
    edge.watches.get(a.owner).kill();
    NodeAssert.equal(output(await edge.handle(a, "list")), "");
    const disconnected = new Promise((resolve) => sse.once("close", resolve));
    edge.reset();
    await disconnected;
    NodeAssert.equal(output(await edge.handle(b, "list")), "");
  },
);

NodeTest.test(
  "wrong Host, cross-origin writes and WebSockets never start a guest connection",
  async (t) => {
    const edge = fixture(t, new Map([[a.owner, { port: 5173 }]]));
    for (const port of [0, -1, 65536, 5737, "5173", 1.5])
      NodeAssert.notEqual((await edge.handle(a, "open", port)).code, 0);
    NodeAssert.notEqual((await edge.handle({ ...a, owner: "bad" }, "open", 5173)).code, 0);
    const url = new URL(output(await edge.handle(a, "open", 5173)));
    for (const [method, headers] of [
      ["GET", { host: "localhost:" + url.port }],
      ["POST", {}],
      ["POST", { origin: "http://other.localhost:" + url.port }],
      ["POST", { origin: url.origin, "sec-fetch-site": "cross-site" }],
      ["GET", websocket],
      ["GET", { ...websocket, origin: "null" }],
    ])
      NodeAssert.equal((await request(url, "/", method, headers))[0], 403);
    const duplicate = NodeNet.connect(Number(url.port), "127.0.0.1");
    duplicate.end("GET / HTTP/1.1\r\nHost: " + url.host + "\r\nHost: localhost\r\n\r\n");
    const [denied] = await NodeEvents.once(duplicate, "data");
    NodeAssert.match(denied.toString(), /^HTTP\/1\.1 40[03] /);
    NodeAssert.equal(edge.openTunnel.mock.callCount(), 1);
    edge.revoke(a.threadId);
    NodeAssert.equal(output(await edge.handle(a, "list")), "");
  },
);

NodeTest.test("a disconnect during a pending open cannot resurrect a route", async (t) => {
  const edge = fixture(t, new Map([[a.owner, { port: 5173 }]]));
  const opening = edge.handle(a, "open", 5173);
  edge.reset();
  NodeAssert.notEqual((await opening).code, 0);
  NodeAssert.equal(edge.watches.get(a.owner).killed, true);
  NodeAssert.equal(output(await edge.handle(a, "list")), "");
});
