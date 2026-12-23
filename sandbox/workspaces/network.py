"""Build a routed public-only network, and broker explicit loopback connections."""
import asyncio
import contextlib
import os
from pathlib import Path
import re
import socket
import subprocess as sp
import time

from store import USER, run


def open_socket(pid, ipv6=False):
    # Socket creation is synchronous. Always re-enter the appliance before yielding.
    with open("/proc/self/ns/net") as default, open(f"/proc/{pid}/ns/net") as target:
        os.setns(target.fileno(), os.CLONE_NEWNET)
        try:
            sock = socket.socket(socket.AF_INET6 if ipv6 else socket.AF_INET)
            sock.setblocking(False)
            return sock
        finally:
            os.setns(default.fileno(), os.CLONE_NEWNET)


async def pipe(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()


async def local_connection(target, port, ipv6=False):
    for family in (ipv6, not ipv6):
        sock = open_socket(target, family)
        try:
            address = ("::1" if family else "127.0.0.1", port)
            await asyncio.wait_for(asyncio.get_running_loop().sock_connect(sock, address), 5)
            return await asyncio.open_connection(sock=sock)
        except OSError:
            sock.close()
            if family != ipv6:
                raise
        except BaseException:
            sock.close()
            raise


async def proxy(reader, writer, target, port, mcp, connections):
    other = None
    pair = asyncio.current_task()
    connections.add(pair)
    try:
        # A session only gets the bearer-authenticated MCP endpoint. No admin,
        # pairing, WebSocket upgrade or second HTTP request on a reused connection.
        if mcp:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            first, *headers = head[:-4].split(b"\r\n")
            if not re.fullmatch(rb"(GET|POST|DELETE) /mcp(?:/up/[!-~]+)?(?:\?[!-~]*)? HTTP/1\.1", first):
                return
            size = None
            clean = [first]
            for header in headers:
                key, value = header.split(b":", 1)
                if not re.fullmatch(rb"[a-zA-Z0-9_-]+", key):
                    return
                key = key.lower()
                if key == b"content-length":
                    if size is not None or not value.strip().isdigit():
                        return
                    size = int(value)
                if key in (b"transfer-encoding", b"upgrade", b"expect"):
                    return
                if key not in (b"connection", b"host", b"origin", b"forwarded") and not key.startswith(b"x-forwarded-"):
                    clean.append(header)
            if (size or 0) > 64 * 1024 * 1024:
                return
        if target:
            upstream, other = await local_connection(target, port)
        else:
            upstream, other = await asyncio.open_connection("127.0.0.1", port)
        if mcp:
            other.write(b"\r\n".join([*clean, b"Host: 127.0.0.1:5737", b"Connection: close", b"", b""]))
            remaining = size or 0
            while remaining:
                chunk = await asyncio.wait_for(reader.readexactly(min(65536, remaining)), 30)
                remaining -= len(chunk)
                other.write(chunk)
                await other.drain()
            await pipe(upstream, writer)
        else:
            async with asyncio.TaskGroup() as group:
                group.create_task(pipe(reader, other))
                group.create_task(pipe(upstream, writer))
    except (OSError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ExceptionGroup):
        pass
    finally:
        connections.discard(pair)
        if other:
            other.close()
        writer.close()


class Forward:
    def __init__(self):
        self.connections = set()

    async def open(self, target, port, local=0, source=None, mcp=False):
        sock = open_socket(source) if source else socket.socket()
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", local))
            self.port = sock.getsockname()[1]
            self.server = await asyncio.start_server(
                lambda r, w: proxy(r, w, target, port, mcp, self.connections), sock=sock)
        except BaseException:
            sock.close()
            raise
        return self

    def close(self):
        self.server.close()
        for connection in tuple(self.connections):
            connection.cancel()


class Network:
    def __init__(self, number):
        self.number = number
        self.link = f"t3w{number:04x}"
        self.started = time.monotonic()
        self.idle = None
        self.routes = {}
        self.process = None

    async def start(self, trial):
        # The keeper is an unprivileged init process outside provider scopes.
        self.process = sp.Popen([*USER, "unshare", "--user", "--map-current-user", "--keep-caps",
            "--net", "--ipc", "--uts", "--mount", "--pid", "--fork", "--kill-child", "--mount-proc",
            "/usr/bin/python3", "-I", "/opt/t3/workspaces/enter.py", "--keeper"],
            stdin=sp.DEVNULL, stdout=sp.PIPE)
        if await asyncio.wait_for(asyncio.to_thread(self.process.stdout.readline), 5) != b"ready\n":
            raise RuntimeError("Private namespace did not start")
        p = self.process.pid
        self.pid = int(Path(f"/proc/{p}/task/{p}/children").read_text().strip())
        address = f"10.217.{self.number // 64}."
        gateway = address + str(4 * (self.number % 64) + 1)
        client = address + str(4 * (self.number % 64) + 2)
        run("ip", "link", "add", self.link, "type", "veth", "peer", "name", "guest0", "netns", str(self.pid))
        run("ip", "addr", "add", gateway + "/30", "dev", self.link)
        run("ip", "link", "set", self.link, "up")
        for args in (["link", "set", "lo", "up"], ["addr", "add", client + "/30", "dev", "guest0"],
                     ["link", "set", "guest0", "up"], ["route", "add", "default", "via", gateway]):
            run("nsenter", "-t", str(self.pid), "-n", "ip", *args)
        for port in ([5737, 19814, 19824] if trial else [5737]):
            self.routes["local", port] = await Forward().open(None, port, port, self.pid, port == 5737)

    def alive(self):
        return self.process.poll() is None

    def close(self):
        for route in self.routes.values():
            route.close()
        self.routes.clear()
        if self.process:
            if self.alive():
                self.process.kill()
            self.process.wait()
            self.process.stdout.close()
        with contextlib.suppress(OSError):
            sp.run(["ip", "link", "del", self.link], stderr=sp.DEVNULL)


def listeners(pid, scopes):
    """Match the namespace's listening socket inodes to their real scope PIDs."""
    sockets = {}
    paths = (Path(f"/proc/{pid}/net/tcp"), Path(f"/proc/{pid}/net/tcp6"))
    for path in paths:
        for line in path.read_text().splitlines()[1:]:
            row = line.split()
            if row[3] != "0A":
                continue
            host, port = row[1].split(":")
            if host in ("0100007F", "00000000", "0"*32, "0"*24+"01000000", "0"*16+"FFFF00000100007F"):
                sockets["socket:[" + row[9] + "]"] = (int(port, 16), len(host) == 32)
    found = {}
    for scope in scopes:
        with contextlib.suppress(FileNotFoundError, ProcessLookupError, PermissionError):
            for procs in scope.rglob("cgroup.procs"):
                for member in procs.read_text().split():
                    proc = Path("/proc") / member
                    with contextlib.suppress(FileNotFoundError, ProcessLookupError, PermissionError):
                        for fd in (proc / "fd").iterdir():
                            with contextlib.suppress(FileNotFoundError, ProcessLookupError, PermissionError):
                                match = sockets.get(os.readlink(fd))
                                if match and (match[0] not in found or not match[1]):
                                    found[match[0]] = (int(member), match[1])
    return found


async def socks(reader, writer, current):
    """Chromium shares a process but each context resolves loopback in its session."""
    other = None
    try:
        async with asyncio.timeout(12):
            async def take(n):
                return await reader.readexactly(n)
            version, count = await take(2)
            if version != 5 or 0 not in await take(count):
                return
            writer.write(b"\x05\x00")
            await writer.drain()
            proto, cmd, reserved, kind = await take(4)
            if (proto, cmd, reserved) != (5, 1, 0):
                return
            if kind == 3:
                host = (await take((await take(1))[0])).decode("ascii").lower().rstrip(".")
            elif kind in (1, 4):
                host = socket.inet_ntop(socket.AF_INET if kind == 1 else socket.AF_INET6,
                                        await take(4 if kind == 1 else 16))
            else:
                return
            port = int.from_bytes(await take(2), "big")
            if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".localhost"):
                net = current()
                if not net or port in (5737, 19814, 19824):
                    return
                upstream, other = await local_connection(net.pid, port, host == "::1")
            else:
                # A browser must never reach appliance loopback by DNS rebinding.
                # Connect to the checked numeric address, without another lookup.
                import ipaddress
                addresses = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
                address = next((row[4][0] for row in addresses
                                if ipaddress.ip_address(row[4][0]).is_global
                                and not ipaddress.ip_address(row[4][0]).is_multicast), None)
                if address is None:
                    return
                upstream, other = await asyncio.open_connection(address, port)
            writer.write(b"\x05\x00\x00\x01" + bytes(6))
            await writer.drain()
        async with asyncio.TaskGroup() as group:
            group.create_task(pipe(reader, other))
            group.create_task(pipe(upstream, writer))
    except (OSError, ValueError, asyncio.IncompleteReadError, ExceptionGroup):
        pass
    finally:
        if other:
            other.close()
        writer.close()
