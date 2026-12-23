"""Repository discovery is read-only. Copies are imported into one private workspace, never into another checkout."""
import asyncio
import ctypes
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import struct
import subprocess as sp
import sys
import tarfile
import weakref

HOME = Path("/Users/jakub")
ROOT = Path("/var/lib/t3-workspaces")
CATALOG = Path("/run/t3-catalog")
BRIDGE = Path("/run/t3-catalog.sock")
IMPORTS = ROOT / "imports"
NAMES = CATALOG / "names.json"


def valid(name):
    return (isinstance(name, str) and name not in (".", "..") and
            re.fullmatch(r"[a-zA-Z0-9._][a-zA-Z0-9._-]{0,199}", name))


def receive(key, name, origin):
    if os.getuid() != 1000 or not re.fullmatch("[a-f0-9]{32}", key) or not valid(name):
        raise ValueError("Invalid import")
    base = IMPORTS / key
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for member in archive:
            parts = Path(member.name).parts
            if (not parts or parts[0] != name or ".." in parts or
                    not (member.isdir() or member.isfile() or member.issym() or member.islnk())):
                raise ValueError("Invalid entry")
            if member.issym() or member.islnk():
                target = Path(member.linkname)
                if target.is_absolute():
                    continue
                dest = base / (Path(member.name).parent if member.issym() else "") / target
                if not dest.resolve().is_relative_to(base / name):
                    continue
            archive.extract(member, base, filter="data")
    git = base / name / ".git"
    if (base / name).is_symlink() or git.is_symlink() or not (git / "HEAD").is_file():
        raise ValueError("Only ordinary repositories can be imported")
    config = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n"
    if re.fullmatch(r"https://github\.com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", origin):
        config += f'[remote "origin"]\n\turl = {origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n'
    with (git / "config").open("x") as f:
        f.write(config)


def publish(names):
    ordered = sorted({s for s in names if valid(s)})
    tmp = CATALOG / ".next"
    tmp.write_text(json.dumps(ordered))
    tmp.chmod(0o644)
    tmp.replace(NAMES)
    # The existing T3 project picker needs a directory to open. Never touch an
    # existing checkout. Test profiles do not alter the production project list.
    if (ROOT / "current").read_text().strip() != "check":
        sp.run(["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups",
                "/usr/bin/python3", "-I", __file__, "folders"], check=True, timeout=5)


def folders():
    if os.getuid() != 1000:
        raise PermissionError()
    path = HOME / ".repos"
    if not path.is_dir() or path.is_symlink():
        raise PermissionError()
    for name in json.loads(NAMES.read_text()):
        if valid(name):
            try:
                (path / name).mkdir(mode=0o700)
            except FileExistsError:
                pass


async def serve(emit, waiting):
    CATALOG.mkdir(mode=0o755, exist_ok=True)
    IMPORTS.mkdir(mode=0o711, exist_ok=True)
    BRIDGE.unlink(missing_ok=True)

    async def request(reader, writer):
        key = secrets.token_hex(16)
        try:
            _, uid, _ = struct.unpack("3i", writer.get_extra_info("socket").getsockopt(
                socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            query = json.loads(await asyncio.wait_for(reader.readline(), 2))
            name = query["name"]
            if uid != 0 or not valid(name) or name not in json.loads(NAMES.read_text()):
                raise PermissionError("Unknown repository")
            if len(waiting) >= 2:
                raise RuntimeError("The bridge is busy")
            stage = IMPORTS / key
            stage.mkdir(mode=0o700)
            os.chown(stage, 1000, 1000)
            future = waiting[key] = asyncio.get_running_loop().create_future()
            emit({"type": "snapshot", "id": key, "name": name})
            if not await asyncio.wait_for(future, 120):
                raise ValueError("Repository transfer failed")
            writer.write(key.encode() + b"\n")
            await writer.drain()
            await asyncio.wait_for(reader.read(1), 120)
        except (OSError, ValueError, KeyError, RuntimeError, TypeError):
            pass
        finally:
            if waiting.pop(key, None) is not None:
                shutil.rmtree(IMPORTS / key, ignore_errors=True)
            writer.close()
    listener = await asyncio.start_unix_server(request, BRIDGE, limit=1024)
    BRIDGE.chmod(0o600)
    return listener


_locks = weakref.WeakValueDictionary()
_transfers = asyncio.Semaphore(2)


async def bring(home, name):
    if not valid(name):
        raise ValueError("Expected the name of a repository in ~/.repos")
    async with _locks.setdefault((home, name), asyncio.Lock()):
        return await import_once(home, name)


async def import_once(home, name):
    target = home / ".repos"
    # Never resolve an agent-supplied symlink in the appliance. Keep the parent
    # directory pinned while a new repository is arriving.
    fd = os.open(target, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            return {"name": name, "created": False}
        async with _transfers:
            return await transfer(fd, name)
    finally:
        os.close(fd)


async def transfer(fd, name):
    reader, writer = await asyncio.open_unix_connection(BRIDGE)
    try:
        writer.write(json.dumps({"name": name}).encode() + b"\n")
        await writer.drain()
        key = (await asyncio.wait_for(reader.readline(), 125)).decode().strip()
        if not re.fullmatch("[a-f0-9]{32}", key):
            raise ValueError("Could not import repository")
        stage = ".t3-import-" + key
        process = await asyncio.create_subprocess_exec(
            "setpriv", "--no-new-privs", "--reuid=1000", "--regid=1000", "--clear-groups",
            "/usr/bin/cp", "-a", "--reflink=auto", "--", IMPORTS / key / name, stage,
            cwd=f"/proc/self/fd/{fd}", pass_fds=(fd,))
        if await process.wait():
            raise RuntimeError("Cannot create private copy")
        # RENAME_NOREPLACE also preserves an empty directory created by
        # the agent while a snapshot was in transit.
        lib = ctypes.CDLL(None, use_errno=True)
        if lib.renameat2(fd, os.fsencode(stage), fd, os.fsencode(name), 1) != 0:
            raise FileExistsError("Local path changed during import. Kept private staging directory " + stage)
        return {"name": name, "created": True}
    finally:
        writer.close()


if __name__ == "__main__":
    if sys.argv[1] == "folders":
        folders()
    else:
        receive(*sys.argv[2:])
