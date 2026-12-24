"""Private OrbStack stdio transport. Only the Mac may change a grant."""
import asyncio
from contextlib import AsyncExitStack, suppress
import fcntl
import json
from pathlib import Path
import re
import signal
import socket
import struct
import sys
import uuid

BASE = Path("/run/t3-bridge")
SERVICE = "t3-work.service"
MAX_LINE = 16 * 1024 * 1024


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode() + b"\n"


def caller(writer):
    sock = writer.get_extra_info("socket")
    pid, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != 1000:
        raise PermissionError()
    return Path(f"/proc/{pid}/cgroup").read_text().strip()


def client_request(data):
    op = data.get("op")
    if op == "edge":
        if data.get("action") == "list" and data.keys() == {"op", "action"}:
            return data
        if (data.get("action") in ("open", "close") and data.keys() == {"op", "action", "port"}
                and type(data["port"]) is int and 1 <= data["port"] <= 65535):
            return data
        return None
    if op not in ("status", "exec", "browse"):
        return None
    if op == "browse" and data.keys() != {"op", "args"}:
        return None
    return {"op": op, "args": data.get("args"), "input": data.get("input")}


class Pending:
    def __init__(self, writer):
        self.writer = writer
        self.checked = asyncio.Event()
        self.thread_id = None


class Relay(asyncio.Protocol):
    def __init__(self, reader):
        self.clients = {}
        self.control = None
        self.pending = {}
        self.draining = set()
        self.closing = False
        self.pump = asyncio.create_task(self.receive(reader))

    def connection_made(self, transport):
        self.output = transport

    def connection_lost(self, exc):
        self.pump.cancel()

    def close_output(self):
        if not self.output.is_closing():
            self.output.abort()

    def emit(self, value):
        if not self.closing and not self.output.is_closing():
            self.output.write(encode(value))

    def accept(self, reader, writer):
        if self.closing:
            writer.transport.abort()
            return
        task = asyncio.create_task(self.handle(reader, writer))
        self.clients[task] = writer
        task.add_done_callback(self.clients.pop)

    async def stop_pump(self):
        self.pump.cancel()
        await asyncio.gather(self.pump, return_exceptions=True)

    async def close(self, server):
        self.closing = True
        server.close()
        clients = self.clients.copy()
        for task, writer in clients.items():
            writer.close()
            task.cancel()

        # Python 3.12 waits for every accepted transport, including stalled readers.
        async def drain():
            async with asyncio.timeout(1):
                await server.wait_closed()
                await asyncio.gather(*clients, return_exceptions=True)

        try:
            await drain()
        except TimeoutError:
            for task, writer in clients.items():
                writer.transport.abort()
                task.cancel()
            await drain()

    async def handle(self, reader, writer):
        session = None
        key = uuid.uuid4().hex
        try:
            group = caller(writer)
            if group.endswith("/app.slice/" + SERVICE):
                # The server is a single process. Do not trust a CLI-provided thread ID.
                if self.control is not None:
                    return
                pid = struct.unpack("3i", writer.get_extra_info("socket").getsockopt(
                    socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]
                check = await asyncio.create_subprocess_exec(
                    "/usr/bin/systemctl", "--user", "--machine=jakub@.host",
                    "show", SERVICE, "-p", "MainPID", "--value",
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    out, _ = await asyncio.wait_for(check.communicate(), 4)
                finally:
                    if check.returncode is None:
                        check.kill()
                        await check.wait()
                if check.returncode or out.strip() != str(pid).encode() or self.control is not None:
                    return
                self.control = writer
                self.emit({"type": "ready"})
                while line := await reader.readline():
                    data = json.loads(line)
                    if data["type"] == "authorized":
                        active = self.pending.get(data["id"])
                        if active is not None and not active.checked.is_set():
                            active.thread_id = data["threadId"]
                            active.checked.set()
                    elif data["type"] == "revoke":
                        # Both lines can arrive before the authorized client resumes.
                        for active in self.pending.values():
                            if active.thread_id == data["threadId"]:
                                active.thread_id = None
                        self.emit(data)
                    elif data["type"] == "state":
                        self.emit(data)
                return
            match = re.fullmatch(
                r"0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/"
                r"app-t3code-agents.slice/app-t3code-agents-[a-f0-9]{12}\.slice/"
                r"(t3code-[a-zA-Z0-9_-]+-owner[a-f0-9]{32}-[a-f0-9]{8}\.scope)(/.*)?",
                group,
            )
            if self.control is None or not match or len(self.pending) >= 64:
                return
            request = client_request(json.loads(await asyncio.wait_for(reader.readline(), 15)))
            if request is None:
                return
            pending = self.pending[key] = Pending(writer)
            self.control.write(encode({"type": "check", "unit": match[1], "id": key}))
            await asyncio.wait_for(pending.checked.wait(), 3)
            thread_id = pending.thread_id
            if not isinstance(thread_id, str) or not thread_id.strip() or caller(writer) != group:
                return
            session = thread_id
            self.emit({**request, "type": "request", "id": key, "threadId": session})
            # Client disconnect also cancels the command.
            await reader.read(1)
        except (OSError, ValueError, KeyError, TypeError, TimeoutError, AttributeError):
            pass
        finally:
            if writer is self.control:
                self.control = None
                self.emit({"type": "offline"})
                if not self.closing:
                    for task, client in self.clients.items():
                        if client is writer:
                            continue
                        if client in self.draining:
                            # The relay is still running. Give queued final replies
                            # longer than a full relay shutdown would allow.
                            timer = asyncio.get_running_loop().call_later(10, client.transport.abort)
                            task.add_done_callback(lambda _, handle=timer: handle.cancel())
                        else:
                            client.transport.abort()
                            task.cancel()
            # A reset also closes the writer. Only a terminal reply from the
            # bridge proves the host no longer has a running command to cancel.
            if self.pending.pop(key, None) and session and writer not in self.draining:
                self.emit({"type": "cancel", "id": key})
            self.draining.discard(writer)
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()

    async def receive(self, reader):
        while line := await reader.readline():
            msg = json.loads(line)
            if msg["type"] == "metrics":
                try:
                    tmp = BASE / "metrics"
                    tmp.write_text(json.dumps(msg["value"]))
                    tmp.chmod(0o644)
                    tmp.replace("/run/t3-host.json")
                except OSError:
                    # The last complete snapshot expires at the consumer.
                    pass
            elif msg["type"] == "set" and self.control:
                self.control.write(line)
            elif msg["type"] == "reply" and msg["id"] in self.pending:
                client = self.pending[msg["id"]].writer
                client.write(line)
                if "code" in msg:
                    self.draining.add(client)
                    client.close()


async def serve(path):
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=MAX_LINE)
    async with AsyncExitStack() as stack:
        pipe, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
        stack.callback(pipe.close)
        relay = Relay(reader)
        loop.add_signal_handler(signal.SIGTERM, relay.pump.cancel)
        stack.callback(loop.remove_signal_handler, signal.SIGTERM)
        stack.push_async_callback(relay.stop_pump)
        await loop.connect_write_pipe(lambda: relay, sys.stdout)
        stack.callback(relay.close_output)
        server = await asyncio.start_unix_server(relay.accept, path, limit=MAX_LINE)
        stack.push_async_callback(relay.close, server)
        path.chmod(0o666)
        with suppress(asyncio.CancelledError):
            await relay.pump


async def main():
    BASE.mkdir(mode=0o755, exist_ok=True)
    with (BASE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = BASE / "bridge.sock"
        path.unlink(missing_ok=True)
        try:
            await serve(path)
        finally:
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    asyncio.run(main())
