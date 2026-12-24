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

    async def start(self):
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-I", "-B", __file__, str(self.base),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        async def stop():
            if proc.returncode is None:
                proc.kill()
            await proc.wait()

        self.addAsyncCleanup(stop)
        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "listening")
        control = await self.connect()
        self.assertEqual(json.loads(await proc.stdout.readline())["type"], "ready")
        return proc, control

    async def connect(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.addAsyncCleanup(writer.wait_closed)
        self.addCleanup(writer.close)
        return reader

    async def test_shutdown_releases_listener_with_control_and_unauthorized_client(self):
        for action in ("eof", "term", "invalid"):
            async with asyncio.timeout(3):
                proc, control = await self.start()
                client = await self.connect()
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
