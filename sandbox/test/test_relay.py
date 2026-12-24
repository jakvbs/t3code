"""Exercise the real relay pipes, listener, peer PID and flock in a private directory."""
import asyncio
import base64
import json
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import unittest

UNIT = "t3code-terminal-owner" + "0" * 32 + "-00000000.scope"
GROUP = ("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/"
         "app-t3code-agents.slice/app-t3code-agents-000000000000.slice/"
         + UNIT + "/runtime/job")


def run_relay():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import relay

    relay.BASE = Path(sys.argv[1])
    start_server = asyncio.start_unix_server
    spawn = asyncio.create_subprocess_exec

    async def listen(*args, **kwargs):
        server = await start_server(*args, **kwargs)
        print('{"type":"listening"}', flush=True)
        return server

    first = True

    def caller(writer):
        nonlocal first
        if first:
            first = False
            return "0::/app.slice/t3-work.service"
        fixture = relay.BASE / "group"
        group = fixture.read_text() if fixture.exists() else GROUP
        print('{"type":"client"}', flush=True)
        return group

    asyncio.start_unix_server = listen
    asyncio.create_subprocess_exec = lambda *args, **kwargs: spawn(
        "/bin/echo", str(os.getppid()), **kwargs)
    relay.caller = caller
    asyncio.run(relay.main())


class Relay(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.base / "bridge.sock"

    async def start(self, stdout=asyncio.subprocess.PIPE):
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-I", "-B", __file__, str(self.base),
            stdin=asyncio.subprocess.PIPE, stdout=stdout,
            stderr=asyncio.subprocess.PIPE,
        )

        async def stop():
            if proc.returncode is None:
                proc.kill()
            await proc.wait()

        self.addAsyncCleanup(stop)
        if stdout != asyncio.subprocess.PIPE:
            return proc
        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "listening")
        control, writer = await self.connect()
        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "ready")
        return proc, control, writer

    async def connect(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.addAsyncCleanup(writer.wait_closed)
        self.addCleanup(writer.close)
        return reader, writer

    async def test_browse_cli_uses_authenticated_scope_without_a_grant_or_stdin(self):
        source = Path(__file__).resolve().parents[1]
        shutil.copy(source / "browse", self.base)
        host = self.base / "host"
        script = (source / "host").read_text()
        socket_path = '"/run/t3-bridge/bridge.sock"'
        self.assertEqual(script.count(socket_path), 1)
        host.write_text(script.replace(socket_path, json.dumps(str(self.path))))
        host.chmod(0o700)
        async with asyncio.timeout(5):
            proc, control, server = await self.start()
            args = ["fill", "e5", "Zażółć\nsecond line", "--tab", "work-mail"]
            cli = await asyncio.create_subprocess_exec(
                self.base / "browse", *args, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            try:
                # Leave stdin open. The dedicated client has no stdin payload.
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                check = json.loads(await control.readline())
                self.assertEqual(check["type"], "check")
                self.assertEqual(check["unit"], UNIT)
                key = check["id"]
                server.write(json.dumps({"type": "authorized", "id": key,
                                         "threadId": "child"}).encode() + b"\n")
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                self.assertEqual(json.loads(await proc.stdout.readline()), {
                    "type": "request", "id": key, "op": "browse", "args": args,
                    "threadId": "child", "input": None,
                })
                for data in ({"out": base64.b64encode(b"page\n").decode()},
                             {"out": base64.b64encode(b"warning\n").decode(), "stderr": True},
                             {"code": 4}):
                    proc.stdin.write(json.dumps({"type": "reply", "id": key, **data}).encode() + b"\n")
                self.assertEqual(await cli.communicate(), (b"page\n", b"warning\n"))
                self.assertEqual(cli.returncode, 4)
                server.close()
                self.assertEqual(json.loads(await proc.stdout.readline()), {"type": "offline"})
            finally:
                if cli.returncode is None:
                    cli.kill()
                await cli.wait()

    async def test_edge_forwards_only_the_authorized_thread_and_preview_fields(self):
        async with asyncio.timeout(5):
            proc, control, server = await self.start()
            for fields in ({"action": "open", "port": 5173}, {"action": "list"},
                           {"action": "close", "port": 5173}):
                client, writer = await self.connect()
                request = {"op": "edge", **fields}
                writer.write(json.dumps(request).encode() + b"\n")
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                check = json.loads(await control.readline())
                key = check["id"]
                self.assertEqual(check, {"type": "check", "unit": UNIT, "id": key})
                server.write(json.dumps({"type": "authorized", "id": key,
                                         "threadId": "child"}).encode() + b"\n")
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                self.assertEqual(json.loads(await proc.stdout.readline()), {
                    "type": "request", "id": key, "threadId": "child", **request,
                })
                reply = json.dumps({"type": "reply", "id": key, "code": 0, "out": "b2sK"}).encode() + b"\n"
                proc.stdin.write(reply)
                self.assertEqual(await client.read(), reply)
            server.close()
            self.assertEqual(json.loads(await proc.stdout.readline()), {"type": "offline"})

    async def test_revoke_before_peer_recheck_invalidates_authorization(self):
        async with asyncio.timeout(5):
            proc, control, server = await self.start()
            client, writer = await self.connect()
            writer.write(b'{"op":"edge","action":"open","port":5173}\n')
            self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
            check = json.loads(await control.readline())
            auth = {"type": "authorized", "id": check["id"], "threadId": "child"}
            revoke = {"type": "revoke", "threadId": "child"}
            server.write((json.dumps(auth) + "\n" + json.dumps(revoke) + "\n").encode())
            self.assertEqual(json.loads(await proc.stdout.readline()), revoke)
            self.assertEqual(await client.read(), b"")

    async def test_edge_rejects_malformed_requests_before_authorization(self):
        async with asyncio.timeout(5):
            proc, control, _ = await self.start()
            opening = {"action": "open", "port": 5173}
            for fields in (
                {}, {"action": "other", "port": 5173}, {"action": "close"},
                {"action": "list", "port": None}, {**opening, "owner": "0" * 32},
                {**opening, "input": ""}, {**opening, "args": []},
                *({**opening, "port": value} for value in (True, "5173", 1.5, 0, 65536)),
            ):
                client, writer = await self.connect()
                writer.write(json.dumps({"op": "edge", **fields}).encode() + b"\n")
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                self.assertEqual(await client.read(), b"", fields)
            proc.stdin.write(b'{"type":"set","id":"still-live"}\n')
            self.assertEqual(json.loads(await control.readline())["id"], "still-live")

    async def test_browser_requests_require_the_same_registered_peer_after_authorization(self):
        for request in ({"op": "browse", "args": ["tabs"]}, {"op": "edge", "action": "list"}):
            await self.check_peer(request)

    async def check_peer(self, request):
        async with asyncio.timeout(5):
            proc, control, server = await self.start()
            group = self.base / "group"
            for case in ("unscoped", "unknown", "spoof", "denied", "moved"):
                group.write_text("0::/other.scope" if case == "unscoped" else GROUP)
                client, writer = await self.connect()
                data = {"op": "other"} if case == "unknown" else request.copy()
                if case == "spoof":
                    data["threadId"] = "parent"
                if case != "unscoped":
                    writer.write(json.dumps(data).encode() + b"\n")
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                if case in ("denied", "moved"):
                    check = json.loads(await control.readline())
                    if case == "moved":
                        group.write_text(GROUP + "/other")
                    server.write(json.dumps({"type": "authorized", "id": check["id"],
                                             "threadId": "child" if case == "moved" else None}).encode() + b"\n")
                    if case == "moved":
                        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                self.assertEqual(await client.read(), b"", case)
            server.close()
            self.assertEqual(json.loads(await proc.stdout.readline()), {"type": "offline"})
            proc.stdin.close()
            self.assertEqual(await proc.wait(), 0)

    async def test_shutdown_releases_listener_with_control_and_unauthorized_client(self):
        for action in ("eof", "term", "invalid"):
            async with asyncio.timeout(3):
                proc, control, _ = await self.start()
                client, _ = await self.connect()
                self.assertEqual(json.loads(await proc.stdout.readline())["type"], "client")
                if action == "term":
                    proc.send_signal(signal.SIGTERM)
                elif action == "invalid":
                    proc.stdin.write(b"invalid\n")
                else:
                    proc.stdin.close()
                code = await proc.wait()
                errors = await proc.stderr.read()
                if action == "invalid":
                    self.assertNotEqual(code, 0)
                    self.assertIn(b"JSONDecodeError", errors)
                else:
                    self.assertEqual(code, 0, errors)
                    self.assertEqual(errors, b"")
                self.assertFalse(self.path.exists())
                self.assertEqual(await control.read(), b"")
                self.assertEqual(await client.read(), b"")

    async def test_stdout_lost_while_stdin_is_still_open(self):
        async with asyncio.timeout(4):
            read, write = os.pipe()
            with os.fdopen(read, "rb") as output, os.fdopen(write, "wb") as target:
                proc = await self.start(target)
                self.assertEqual(json.loads(await asyncio.to_thread(output.readline))["type"], "listening")
            self.assertEqual(await proc.wait(), 0, await proc.stderr.read())
            self.assertFalse(self.path.exists())

    async def streaming(self):
        proc, control, self.control = await self.start()
        client, writer = await self.connect()
        writer.write(b'{"op":"exec"}\n')
        key = json.loads(await control.readline())["id"]
        self.control.write(json.dumps(dict(type="authorized", id=key, threadId="test")).encode() + b"\n")
        message = json.loads(await proc.stdout.readline())
        while message["type"] == "client":
            message = json.loads(await proc.stdout.readline())
        self.assertEqual((message["type"], message["id"]), ("request", key))
        packet = json.dumps(dict(type="reply", id=key, out="x" * 3000000)).encode() + b"\n"
        return proc, control, client, writer, key, packet

    async def test_client_reset_with_unread_output_cancels_the_command(self):
        async with asyncio.timeout(5):
            proc, control, _, writer, key, packet = await self.streaming()
            writer.transport.pause_reading()
            proc.stdin.write(packet + b'{"type":"set","id":"sent"}\n')
            await proc.stdin.drain()
            self.assertEqual(json.loads(await control.readline())["id"], "sent")
            writer.transport.abort()
            self.assertEqual(json.loads(await proc.stdout.readline()), {"type": "cancel", "id": key})
            proc.stdin.close()
            self.assertEqual(await proc.wait(), 0)

    async def test_control_loss_drains_a_completed_reply(self):
        async with asyncio.timeout(6):
            proc, control, client, writer, key, packet = await self.streaming()
            end = json.dumps(dict(type="reply", id=key, code=0)).encode() + b"\n"
            # The next control message proves both frames reached the relay first.
            proc.stdin.write(packet + end + b'{"type":"set","id":"sent"}\n')
            await proc.stdin.drain()
            self.assertEqual(json.loads(await control.readline())["id"], "sent")
            self.control.close()
            self.assertEqual(json.loads(await proc.stdout.readline())["type"], "offline")
            # A paused recipient outlives the short shutdown budget. The relay is still running.
            await asyncio.sleep(1.5)
            data = await client.read()
            self.assertEqual(len(data), len(packet) + len(end))
            self.assertTrue(data.endswith(end))
            proc.stdin.close()
            self.assertEqual(await proc.wait(), 0)
            self.assertEqual(await proc.stdout.read(), b"")

    async def test_metrics_write_failure_keeps_control(self):
        async with asyncio.timeout(3):
            proc, control, _ = await self.start()
            (self.base / "metrics").mkdir()
            proc.stdin.write(b'{"type":"metrics","value":{}}\n{"type":"set","id":"still-live"}\n')
            self.assertEqual(json.loads(await control.readline())["id"], "still-live")
            proc.stdin.close()
            self.assertEqual(await proc.wait(), 0)


if __name__ == "__main__":
    run_relay()
