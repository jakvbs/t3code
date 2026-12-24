"""Private bridge and workspace sockets, with real helper processes and TCP listeners."""
import asyncio
import base64
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
from types import ModuleType
import unittest
from unittest.mock import patch

WORKSPACES = Path(__file__).resolve().parents[1] / "workspaces"
OWNER = "a" * 32


def run():
    path, *args = sys.argv[1:]
    if args[0] == "edge":
        cli = ModuleType("t3_env")
        SourceFileLoader("t3_env", str(WORKSPACES / "t3-env")).exec_module(cli)
        cli.DATA = cli.RUN = Path(path).parent
        cli.BRIDGE = path
        sys.argv = ["t3-env", *args]
        with patch.object(Path, "iterdir", return_value=()):
            cli.main()
        return
    sys.path.insert(0, str(WORKSPACES))
    import edge
    edge.CONTROL = path
    try:
        edge.main(args[0], int(args[1]))
    except (OSError, ValueError):
        sys.exit(1)


class Edge(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.requests = []
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "control"
        control = await asyncio.start_unix_server(self.control, self.path)
        self.addAsyncCleanup(control.wait_closed)
        self.addCleanup(control.close)

    async def control(self, reader, writer):
        request = json.loads(await reader.readline())
        self.requests.append(request)
        writer.write(json.dumps(self.reply).encode() + b"\n")
        writer.close()
        await writer.wait_closed()

    async def start(self, *args):
        child = await asyncio.create_subprocess_exec(
            sys.executable, "-I", "-B", __file__, self.path, *args,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)

        async def stop():
            if child.returncode is None:
                child.kill()
                await child.wait()
            child.stdin.close()

        self.addAsyncCleanup(stop)
        return child

    async def test_cli_sends_only_the_operation_and_port(self):
        url = b"http://random.localhost:40000/\n"
        self.reply = {"code": 0, "out": base64.b64encode(url).decode()}
        for args, fields in [
            (["5173"], {"action": "open", "port": 5173}),
            (["--list"], {"action": "list"}),
            (["--close", "5173"], {"action": "close", "port": 5173}),
        ]:
            child = await self.start("edge", *args)
            self.assertEqual(await child.communicate(), (url, b""))
            self.assertEqual(self.requests.pop(), {"op": "edge", **fields})
        self.reply = {"code": 1, "error": "No matching listener"}
        child = await self.start("edge", "5173")
        self.assertEqual(await child.communicate(), (b"", b"No matching listener\n"))
        self.assertEqual(child.returncode, 1)
        for args in [["--close", "0"], ["--list", "5173"], ["127.0.0.1:5173"]]:
            child = await self.start("edge", *args)
            await child.communicate()
            self.assertNotEqual(child.returncode, 0)
        self.assertEqual(len(self.requests), 1)

    async def test_only_the_managers_forward_for_the_pinned_listener_receives_http(self):
        received = []
        response = b"Not an HTTP server\r\n"

        async def app(reader, writer):
            received.append(await reader.readuntil(b"\r\n\r\n"))
            writer.write(response)
            writer.close()
            await writer.wait_closed()

        forward = await asyncio.start_server(app, "127.0.0.1", 0)
        self.addAsyncCleanup(forward.wait_closed)
        self.addCleanup(forward.close)

        def listen(port):
            sock = self.enterContext(socket.socket())
            sock.bind(("127.0.0.1", port))
            sock.listen()
            return sock

        session = listen(0)
        port = session.getsockname()[1]
        entry = {"port": port, "forwardPort": forward.sockets[0].getsockname()[1], "pid": os.getpid()}
        self.reply = {"ports": [entry]}
        async with asyncio.timeout(6):
            denied = await self.start(OWNER, str(port))
            self.assertEqual(await denied.communicate(b"watch\n"), (b"", b""))
            self.assertNotEqual(denied.returncode, 0)
            self.assertEqual(len(received), 1)
            received.clear()
            response = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
            watch = await self.start(OWNER, str(port))
            watch.stdin.write(b"watch\n")
            pin = await watch.stdout.readline()
            self.assertRegex(pin, rb"^\d+:\d+:\d+\n$")
            probe = received.pop().splitlines()
            self.assertEqual(probe[0], b"HEAD / HTTP/1.1")
            self.assertIn(f"Host: 127.0.0.1:{port}".encode(), probe)

            request = f"GET /asset HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n".encode()
            child = await self.start(OWNER, str(port))
            child.stdin.write(pin + request)
            self.assertTrue((await child.stdout.read()).endswith(b"\r\n\r\nok"))
            self.assertEqual(await child.wait(), 0)
            self.assertEqual(received.pop(), request)

            session.close()
            listen(port)
            for rows in [[entry], [], [{**entry, "port": port + 1}], [entry, entry]]:
                self.reply = {"ports": rows}
                child = await self.start(OWNER, str(port))
                child.stdin.write(pin + request)
                self.assertEqual(await child.stdout.read(), b"")
                self.assertNotEqual(await child.wait(), 0)
            self.assertFalse(received)
            self.assertTrue(all(row == {"op": "ports", "owner": OWNER} for row in self.requests))
            # A replaced listener must also end the idle watch without a client close.
            await watch.wait()


if __name__ == "__main__":
    run()
