"""Exercise the real relay pipes, listener, peer PID and flock in a private directory."""
import asyncio
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest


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
        print('{"type":"client"}', flush=True)
        return ("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/"
                "app-t3code-agents.slice/app-t3code-agents-000000000000.slice/"
                "t3code-test-owner" + "0" * 32 + "-00000000.scope")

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
        control, self.control = await self.connect()
        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "ready")
        return proc, control

    async def connect(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.addAsyncCleanup(writer.wait_closed)
        self.addCleanup(writer.close)
        return reader, writer

    async def test_shutdown_releases_listener_with_control_and_unauthorized_client(self):
        for action in ("eof", "term", "invalid"):
            async with asyncio.timeout(3):
                proc, control = await self.start()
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
        proc, control = await self.start()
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
            proc, control = await self.start()
            (self.base / "metrics").mkdir()
            proc.stdin.write(b'{"type":"metrics","value":{}}\n{"type":"set","id":"still-live"}\n')
            self.assertEqual(json.loads(await control.readline())["id"], "still-live")
            proc.stdin.close()
            self.assertEqual(await proc.wait(), 0)


if __name__ == "__main__":
    run_relay()
