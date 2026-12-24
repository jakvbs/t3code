"""Discover checkouts on the Linux workstation and import a private copy once."""
import asyncio
import ctypes
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess as sp
import sys
import weakref

REPOS = Path("/Users/jakub/.repos")
IMPORTS = Path("/var/lib/t3-workspaces/imports")
AS_USER = ("setpriv", "--no-new-privs", "--reuid=1000", "--regid=1000", "--clear-groups")
EXCLUDE = (
    ".DS_Store",
    "node_modules",
    ".pnpm-store",
    ".venv",
    "__pycache__",
    ".turbo",
    ".env",
    ".env.*",
    ".envrc",
    ".direnv",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".docker",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.keystore",
    "id_rsa",
    "id_ed25519",
    "credentials.json",
    "secrets.json",
    "*.tfstate*",
    "*.sock",
    ".git/config",
    ".git/config.worktree",
    ".git/credentials",
    ".git/objects/info/alternates",
    ".git/hooks",
    ".git/logs",
    ".git/worktrees",
    ".git/modules",
    ".git/FETCH_HEAD",
    ".git/*.lock",
    ".git/fsmonitor--daemon.ipc",
)


def valid(name):
    return (isinstance(name, str) and name not in (".", "..") and
            re.fullmatch(r"[a-zA-Z0-9._][a-zA-Z0-9._-]{0,199}", name))


def checkout(path):
    try:
        return (stat.S_ISDIR(path.lstat().st_mode) and
                stat.S_ISDIR((path / ".git").lstat().st_mode) and
                stat.S_ISREG((path / ".git/HEAD").lstat().st_mode))
    except OSError:
        return False


def repositories():
    if REPOS.is_symlink() or not REPOS.is_dir():
        return []
    return sorted(p.name for p in REPOS.iterdir() if valid(p.name) and checkout(p))


def snapshot(name, destination):
    # Runs as the workstation user, outside every session. Never execute hooks
    # or transfer local Git settings, host paths or authentication material.
    if not valid(name) or REPOS.is_symlink() or not checkout(REPOS / name):
        raise ValueError("Unknown Linux repository")
    source = REPOS / name
    config = source / ".git/config"
    safe = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n"
    if not config.is_symlink() and config.is_file() and config.stat().st_size <= 1024 * 1024:
        origin = sp.run(["/usr/bin/git", "config", "--no-includes", "--file", config,
                         "--get", "remote.origin.url"], capture_output=True, timeout=5)
        url = origin.stdout.decode(errors="replace").strip()
        match = re.fullmatch(r"(?:https://github\.com/|git@github\.com:)([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)", url)
        if origin.returncode == 0 and match:
            safe += (f'[remote "origin"]\n\turl = https://github.com/{match[1]}\n'
                     '\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    destination.mkdir(mode=0o700)
    sp.run(["/usr/bin/rsync", "-rltp", "--safe-links", "--chmod=Du+rwx",
            *("--exclude=" + pattern for pattern in EXCLUDE), "--",
            str(source) + "/", destination], check=True, timeout=115)
    if not checkout(destination):
        raise ValueError("Incomplete Linux checkout")
    with (destination / ".git/config").open("x") as f:
        f.write(safe)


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
    if name not in repositories():
        raise ValueError("Unknown Linux repository")
    IMPORTS.mkdir(mode=0o711, exist_ok=True)
    key = secrets.token_hex(16)
    private = IMPORTS / key
    private.mkdir(mode=0o700)
    try:
        os.chown(private, 1000, 1000)
        process = await asyncio.create_subprocess_exec(
            *AS_USER, "/usr/bin/python3", "-I", "-B", __file__, key, name)
        if await process.wait():
            raise RuntimeError("Cannot read Linux checkout")
        stage = ".t3-import-" + key
        process = await asyncio.create_subprocess_exec(
            *AS_USER, "/usr/bin/cp", "-aT", "--reflink=auto", "--", private / name, stage,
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
        shutil.rmtree(private)


if __name__ == "__main__":
    key, name = sys.argv[1:]
    if os.getuid() != 1000 or not re.fullmatch("[a-f0-9]{32}", key) or not valid(name):
        raise ValueError("Invalid Linux import")
    snapshot(name, IMPORTS / key / name)
