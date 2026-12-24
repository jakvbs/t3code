"""Fixed-purpose local control plane. No host paths, shell commands or caller PIDs in its protocol."""
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import errno
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import struct
import subprocess as sp
import sys
import time
import traceback
import weakref

sys.path.insert(0, "/opt/t3/workspaces")
from admission import Admission, has_room
import catalog
from changes import inbox, publish, current
from history import directory
from network import Forward, Network, listeners, socks
from store import (HOME, SCOPES, SCOPE, RUN, Store, TransferredWorkspace, UnassignedWorkspace,
                   active, identifier, run)

BRIDGE_UID = 0


def peer(writer):
    pid, uid, _ = struct.unpack("3i", writer.get_extra_info("socket").getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    group = Path(f"/proc/{pid}/cgroup").read_text().strip().removeprefix("0::")
    if uid == 0:
        return None
    if uid != 1000:
        raise PermissionError("Unknown user")
    if group == "/user.slice/user-1000.slice/user@1000.service/app.slice/t3-work.service":
        main = run("systemctl", "--user", "--machine=jakub@.host", "show",
                   "t3-work.service", "-p", "MainPID", "--value", stdout=sp.PIPE)
        if int(main.stdout) == pid:
            return None
    scope = Path("/sys/fs/cgroup" + group.split(".scope/")[0]+(".scope" if ".scope/" in group else "")).relative_to(SCOPES)
    match = SCOPE.fullmatch(str(scope))
    if not match:
        raise PermissionError("Missing owning scope")
    return match[2]


class Manager:
    def __init__(self):
        self.store = Store()
        self.admission = Admission(lambda: has_room(SCOPES))
        self.networks = {}
        self.offers = {}
        self.browsers = {}
        self.sharing = {}
        self.lock = asyncio.Lock()
        self.creating = weakref.WeakValueDictionary()
        self.assignments = weakref.WeakValueDictionary()
        self.imports = {}

    @asynccontextmanager
    async def assignment(self, owner, *, snapshot=False):
        # A clone or transfer must not inherit half an import. Wait outside the
        # lock so existing sessions can still enter and read unrelated repos.
        lock = self.assignments.setdefault(owner, asyncio.Lock())
        while True:
            async with lock:
                pending = self.imports.get(owner)
                if not snapshot or not pending:
                    yield
                    return
            await asyncio.wait(tuple(pending))

    async def bring(self, owner, repository):
        async with self.assignment(owner):
            if not self.store.resumable(owner):
                raise ValueError("Unknown workspace owner")
            done = asyncio.get_running_loop().create_future()
            pending = self.imports.setdefault(owner, set())
            pending.add(done)
        try:
            return await catalog.bring(RUN / owner / "home", repository)
        finally:
            done.set_result(None)
            pending.remove(done)
            if not pending:
                del self.imports[owner]

    def revoke(self, owner, port=None):
        for token, (origin, offered, _) in list(self.offers.items()):
            if origin == owner and (port is None or offered == port):
                del self.offers[token]
        for net in self.networks.values():
            for pair in list(net.routes):
                if pair[0] == owner and (port is None or port == pair[1]):
                    net.routes.pop(pair).close()

    async def share(self, owner, req):
        action = req["action"]
        if action == "repos":
            names = catalog.repositories()
            if req.get("status"):
                return {"repos": {name: catalog.latest.get(name, {"status": "unchecked"}) for name in names}}
            return {"names": names}
        if action == "publish":
            return publish(self.store, owner, req)
        if action == "review":
            return current(self.store, owner, req["token"])
        port = req.get("port", 0)
        if not isinstance(port, int) or not (0 <= port <= 65535):
            raise ValueError("Invalid port")
        if action == "revoke":
            self.revoke(owner, port)
            return {"revoked": port}
        now = time.monotonic()
        self.offers = {k: v for k, v in self.offers.items() if v[2] > now}
        network = self.networks[owner]
        if action == "share":
            if port not in listeners(network.pid, active(owner)):
                raise ValueError("No matching listener in this session")
            if len(self.offers) >= 512:
                raise ValueError("Too many pending offers")
            token = secrets.token_urlsafe(24)
            self.offers[token] = (owner, port, now + 300)
            return {"connect": f"t3-env connect {token}", "expiresInSeconds": 300}
        if action == "connect":
            origin, offered, _ = self.offers[req["code"]]
            if origin == owner or (origin, offered) in network.routes:
                raise ValueError("Duplicate route")
            source = self.networks[origin]
            if offered not in listeners(source.pid, active(origin)):
                raise ValueError("No matching listener in source session")
            try:
                route = await Forward().open(source.pid, offered, port or offered, network.pid)
            except OSError as exc:
                if exc.errno == errno.EADDRINUSE:
                    raise ValueError(f"Port {port or offered} is busy. Retry with --port <free-port>") from exc
                raise
            del self.offers[req["code"]]
            network.routes[origin, offered] = route
            return {"url": f"http://127.0.0.1:{route.port}", "port": route.port}
        raise ValueError("Unknown request")

    async def ports(self, owner):
        network = self.networks.get(owner)
        if not network or not network.alive():
            return {"ports": []}
        entries = listeners(network.pid, active(owner))
        for key in list(network.routes):
            if key[0] == "forward" and key[1] not in entries:
                network.routes.pop(key).close()
        result = []
        for port, (pid, _) in sorted(entries.items())[:128]:
            key = ("forward", port)
            if key not in network.routes:
                network.routes[key] = await Forward().open(network.pid, port)
            result.append(dict(port=port, pid=pid, forwardPort=network.routes[key].port))
        return {"ports": result}

    async def browser(self, owner):
        if owner not in self.browsers:
            server = await asyncio.start_server(
                lambda r, w: socks(r, w, lambda: self.networks.get(owner)), "127.0.0.1", 0)
            self.browsers[owner] = server
        return {"port": self.browsers[owner].sockets[0].getsockname()[1]}

    def stop(self, owner):
        self.revoke(owner)
        self.sharing.pop(owner).close()
        self.networks.pop(owner).close()

    async def watch(self):
        while True:
            await asyncio.sleep(2)
            async with self.lock:
                for owner, net in list(self.networks.items()):
                    if not net.alive():
                        self.stop(owner)
                    elif any(active(owner)):
                        net.idle = None
                    elif net.idle is None:
                        net.idle = time.monotonic()
                    elif time.monotonic() - net.idle >= 4:
                        self.stop(owner)

    async def enter(self, owner, row):
        inbox(owner)
        if owner in self.networks and not self.networks[owner].alive():
            self.stop(owner)
        if owner not in self.networks:
            used = {net.number for net in self.networks.values()}
            number = next(i for i in range(1, 16384) if i not in used)
            net = Network(number)
            server = None
            try:
                await net.start(self.store.trial)
                path = RUN / owner / "session/share.sock"
                path.unlink(missing_ok=True)
                server = await asyncio.start_unix_server(
                    lambda r, w: self.handle(r, w, owner), path, limit=4096)
                os.chown(path, 0, 1000)
                path.chmod(0o660)
                self.sharing[owner] = server
                self.networks[owner] = net
            except BaseException:
                if server is not None:
                    server.close()
                net.close()
                raise
        net = self.networks[owner]
        net.idle = None
        return dict(owner=owner, workspace=row["id"], trial=self.store.trial, pid=net.pid)

    async def install(self, staged, parent, revision, cwd, check_client, *, enter):
        async with self.lock:
            previous = self.networks.get(staged.owner)
            try:
                with self.store.install(staged, parent, revision, cwd, check_client) as row:
                    if enter:
                        return await self.enter(staged.owner, row)
                    return row
            except BaseException:
                if (enter and staged.owner in self.networks and self.networks[staged.owner] is not previous
                        and not self.store.registered(staged.base)):
                    self.stop(staged.owner)
                raise

    async def control(self, caller, req, client=None):
        def check_client():
            if client is not None and client.poll(0):
                raise ConnectionError("Caller disconnected")

        prepare = caller is None and req["op"] == "prepare"
        restore = caller is None and req["op"] == "restore"
        repository = req.get("repository") if caller and req["op"] == "enter" else None
        cwd = None
        revision = req.get("revision") if prepare else None
        if revision is not None:
            identifier(revision)
        if prepare and "cwd" in req:
            if not isinstance(req["cwd"], str) or "\0" in req["cwd"]:
                raise ValueError("Invalid project path")
            cwd = Path(req["cwd"])
            if not cwd.is_relative_to(HOME) or ".." in cwd.parts:
                raise ValueError("Expected a project under the sandbox home")
            repos = HOME / ".repos"
            if cwd != repos and cwd.is_relative_to(repos):
                repository = cwd.relative_to(repos).parts[0]

        async with AsyncExitStack() as stack, AsyncExitStack() as sources:
            if (caller and req["op"] == "enter") or prepare or restore:
                owner = caller or identifier(req["owner"])
                parent = req.get("parent") if prepare else None
                old = req.get("predecessor") if prepare else None
                # Queue duplicate creators before taking any source locks. The
                # first may have released its parent and still be importing.
                if not restore and not self.store.get(owner):
                    await stack.enter_async_context(self.creating.setdefault(owner, asyncio.Lock()))
                # Only a new assignment needs its source. Existing sessions use their own volume.
                if (parent or old) and self.store.get(owner):
                    parent = None
                    old = None
                for key in sorted({identifier(key) for key in (owner, parent, old) if key}):
                    locks = stack if key == owner else sources
                    await locks.enter_async_context(self.assignment(key, snapshot=key != owner))
                if not restore and not old and not self.store.resumable(owner):
                    check_client()
                    source = self.store.source(parent)
                    if not source:
                        await sources.aclose()
                    seeds = None if source or self.store.trial else await catalog.primary(self.store.lower)
                    staged = await stack.enter_async_context(self.store.volume(owner, source, check_client))
                    # The copy is private now. Later parent turns cannot change it.
                    await sources.aclose()
                    if seeds:
                        await catalog.seed(staged.base / "home", seeds)
                    if repository:
                        check_client()
                        await catalog.bring(staged.base / "home", repository)
                    return await self.install(staged, parent, revision, cwd, check_client, enter=bool(caller))
            async with self.lock:
                check_client()
                reply = await self.action(caller, req)
        if repository:
            await self.bring(owner, repository)
        if revision and cwd:
            if self.store.revision(owner) != revision or not self.store.resumable(owner):
                raise ValueError("Workspace assignment changed during import")
            self.store.project(owner, cwd)
        return reply

    async def action(self, caller, req):
        if caller:
            if req["op"] != "enter":
                raise PermissionError("Only T3 can assign workspaces")
            return await self.enter(caller, self.store.prepare(caller))
        if req["op"] == "status":
            return dict(image=self.store.image, sessions=len(self.networks), queued=len(self.admission.pending))
        owner = identifier(req["owner"])
        if req["op"] == "ports":
            return await self.ports(owner)
        if req["op"] == "browser":
            return await self.browser(owner)
        if req["op"] == "restore":
            return self.store.restore(owner)
        if req["op"] == "prepare":
            old = req.get("predecessor")
            if old and not req.get("revision") and not self.store.get(owner):
                raise ValueError("Only a new run may transfer a workspace")
            row = self.store.assign(owner, req.get("parent"), old, req.get("revision"))
            if old and old in self.networks:
                self.stop(old)
            return row
        raise ValueError("Invalid request")

    async def handle(self, reader, writer, expected=None):
        client = None
        try:
            caller = peer(writer)
            req = json.loads(await asyncio.wait_for(reader.readline(), 3))
            if expected is not None and caller != expected:
                raise PermissionError("Mismatched share socket")
            waiting = 0
            if expected is None and caller and req["op"] == "enter" and caller not in self.networks:
                waiting = await self.admission.admit(caller, reader)
            if expected and req.get("action") == "open":
                reply = await self.bring(caller, req["name"])
            elif expected is not None:
                async with self.lock:
                    reply = await self.share(caller, req)
            else:
                if caller is None and req["op"] == "prepare":
                    # T3 half-closes after writing the request. Only POLLHUP/ERR means it left.
                    client = select.poll()
                    client.register(writer.get_extra_info("socket"), 0)
                reply = await self.control(caller, req, client)
                if caller and req["op"] == "enter":
                    reply["waitMs"] = waiting
        except asyncio.CancelledError:
            writer.close()
            raise
        except ConnectionError:
            if client is not None and client.poll(0):
                writer.close()
                return
            reply = {"error": "Caller disconnected"}
        except KeyError:
            reply = {"error":"Invalid or expired request"}
        except UnassignedWorkspace as exc:
            reply = {"error": str(exc), "reason": "unassigned"}
        except TransferredWorkspace as exc:
            reply = {"error": str(exc), "reason": "transferred"}
        except Exception as exc:
            if not isinstance(exc, (PermissionError, ValueError)):
                traceback.print_exc()
            reply = {"error": str(exc)}
        try:
            writer.write(json.dumps(reply).encode() + b"\n")
            await writer.drain()
        except ConnectionError:
            pass
        finally:
            writer.close()


async def main():
    manager = Manager()
    # Sessions bind the directory once, even if the relay creates its socket later.
    if not manager.store.trial:
        with directory(RUN.parent, Path("t3-bridge"), create=True) as fd:
            info = os.fstat(fd)
            if info.st_uid != BRIDGE_UID or info.st_mode & 0o022:
                raise PermissionError("Unsafe bridge directory")
            if info.st_mode & 0o777 != 0o755:
                os.fchmod(fd, 0o755)
    path = RUN / "control.sock"
    path.unlink(missing_ok=True)
    server = await asyncio.start_unix_server(manager.handle, path, limit=4096)
    os.chown(path, 0, 1000)
    path.chmod(0o660)
    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    watch = asyncio.create_task(manager.watch())
    refresh = None if manager.store.trial else asyncio.create_task(catalog.background())
    async with server:
        await stop.wait()
    if refresh:
        refresh.cancel()
    watch.cancel()
    for owner in list(manager.networks):
        manager.stop(owner)


if __name__ == "__main__":
    asyncio.run(main())
