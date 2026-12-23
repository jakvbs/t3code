"""Private OrbStack stdio transport. Only the Mac may change a grant."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import struct
import sys
import uuid

sys.path.insert(0,"/opt/t3/workspaces")
import catalog

BASE = Path("/run/t3-bridge")
SERVICE = "t3-work.service"
MAX_LINE = 16 * 1024 * 1024
pending = {}
control = None


def encode(value):
    return json.dumps(value, separators=(",", ":")).encode() + b"\n"


def emit(value):
    sys.stdout.buffer.write(encode(value))
    sys.stdout.buffer.flush()


def caller(writer):
    sock = writer.get_extra_info("socket")
    pid, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != 1000:
        raise PermissionError()
    return Path(f"/proc/{pid}/cgroup").read_text().strip()


async def handle(reader, writer):
    global control
    session = None
    key = uuid.uuid4().hex
    try:
        group = caller(writer)
        if group.endswith("/app.slice/" + SERVICE):
            # The server is a single process. Do not trust a CLI-provided thread ID.
            if control is not None:
                return
            pid = struct.unpack("3i", writer.get_extra_info("socket").getsockopt(
                socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]
            check = await asyncio.create_subprocess_exec(
                "/usr/bin/systemctl", "--user", "--machine=jakub@.host",
                "show", SERVICE, "-p", "MainPID", "--value",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await asyncio.wait_for(check.communicate(), 4)
            if out.strip() != str(pid).encode() or control is not None:
                return
            control = writer
            emit({"type": "ready"})
            while line := await reader.readline():
                data = json.loads(line)
                if data["type"] == "authorized":
                    active = pending.get(data["id"])
                    if active is not None and not active[1].done():
                        active[1].set_result(data["threadId"])
                elif data["type"] in ("state", "revoke"):
                    emit(data)
            return
        match = re.fullmatch(
            r"0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code.slice/"
            r"app-t3code-agents.slice/app-t3code-agents-[a-f0-9]{12}\.slice/"
            r"(t3code-[a-zA-Z0-9_-]+-owner[a-f0-9]{32}-[a-f0-9]{8}\.scope)(/.*)?",
            group,
        )
        if control is None or not match or len(pending) >= 64:
            return
        data = json.loads(await asyncio.wait_for(reader.readline(), 15))
        if data.get("op") not in ("status", "exec"):
            return
        auth = asyncio.get_running_loop().create_future()
        pending[key] = (writer, auth)
        control.write(encode({"type": "check", "unit": match[1], "id": key}))
        session = await asyncio.wait_for(auth, 3)
        if not session or caller(writer) != group:
            return
        emit({"type": "request", "id": key, "threadId": session, "op": data["op"],
              "args": data.get("args"), "input": data.get("input")})
        # Client disconnect also cancels the command.
        await reader.read(1)
    except (OSError, ValueError, KeyError, TypeError, TimeoutError, AttributeError):
        pass
    finally:
        if writer is control:
            control = None
            emit({"type": "offline"})
            for client, _ in list(pending.values()):
                client.close()
        if pending.pop(key, None) and session:
            emit({"type": "cancel", "id": key})
        writer.close()


async def main():
    BASE.mkdir(mode=0o755, exist_ok=True)
    lock = (BASE / "lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    path = BASE / "bridge.sock"
    path.unlink(missing_ok=True)
    server = await asyncio.start_unix_server(handle, path, limit=MAX_LINE)
    path.chmod(0o666)
    reader = asyncio.StreamReader(limit=MAX_LINE)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    requests = {}
    repositories = await catalog.serve(emit,requests)
    async with server, repositories:
        while line := await reader.readline():
            msg = json.loads(line)
            if msg["type"] == "catalog":
                catalog.publish(msg["names"])
            elif msg["type"] == "snapshot-result":
                future = requests.get(msg["id"])
                if future is not None and not future.done():
                    future.set_result(msg.get("ok") is True)
            elif msg["type"] == "metrics":
                tmp = BASE / "metrics"
                tmp.write_text(json.dumps(msg["value"]))
                tmp.chmod(0o644)
                tmp.replace("/run/t3-host.json")
            elif msg["type"] == "set" and control:
                control.write(line)
            elif msg["type"] == "reply" and msg["id"] in pending:
                client = pending[msg["id"]][0]
                client.write(line)
                if "code" in msg:
                    client.close()
    path.unlink(missing_ok=True)


if __name__ == "__main__":
    asyncio.run(main())
