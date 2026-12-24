"""Discover checkouts on the Linux workstation and import a private copy once."""
import asyncio
import ctypes
from fnmatch import translate
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess as sp
import sys
import time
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
)
EXCLUDED = re.compile("|".join(map(translate, EXCLUDE)))
PRIMARY = ("legible", "t3code", "dotfiles")
REFRESH_INTERVAL = 5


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


def git(repo, *args, optional=False, network=False, data=None):
    if os.getuid() != 1000:
        raise PermissionError("Git requires the Linux owner")
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=str(REPOS.parent), USER="jakub",
               GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="https" if network else "file",
               GIT_NO_REPLACE_OBJECTS="1", LC_ALL="C")
    if not network:
        env.update(GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
    result = sp.run(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                     "-c", "core.askPass=/bin/false", *args], cwd=repo, env=env, input=data,
                    capture_output=True, timeout=8 if network else 110, check=not optional)
    if result.returncode == 0:
        return os.fsdecode(result.stdout).rstrip("\n")


def origin_url(repo):
    return git(repo, "config", "--local", "--no-includes", "--get", "remote.origin.url", optional=True)


def origin(repo):
    match = re.fullmatch(r"(?:(?:https://|ssh://git@)github\.com/|git@github\.com:)([\w.-]+/[\w.-]+)/?",
                         origin_url(repo) or "", re.ASCII)
    if match and not {".", ".."}.intersection(match[1].split("/")):
        return "https://github.com/" + match[1]


def fetch(repo, url, branch):
    if git(repo, "symbolic-ref", "-q", f"refs/remotes/origin/{branch}", optional=True):
        raise ValueError("Expected a direct tracking ref")
    if git(repo, "ls-remote", "--get-url", url, network=True) != url:
        raise ValueError("Unexpected Git URL rewrite")
    git(repo, "-c", "http.followRedirects=false", "-c", "http.sslVerify=true", "fetch", "--no-tags",
        "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", url,
        f"refs/heads/{branch}:refs/remotes/origin/{branch}", network=True)


def inspect(name):
    if not valid(name) or REPOS.is_symlink() or not checkout(REPOS / name):
        raise ValueError("Unknown Linux repository")
    repo = REPOS / name
    local = git(repo, "rev-parse", "--verify", "HEAD^{commit}")
    ref = git(repo, "symbolic-ref", "-q", "HEAD", optional=True)
    branch = ref.removeprefix("refs/heads/") if ref else None
    url = origin(repo)
    result = dict(branch=branch, url=url, local=local, commit=local, status="no-upstream")
    if not branch or not url:
        return result
    remote = git(repo, "config", "--local", "--get", f"branch.{branch}.remote", optional=True)
    merge = git(repo, "config", "--local", "--get", f"branch.{branch}.merge", optional=True)
    if remote != "origin" or merge != "refs/heads/" + branch:
        return result
    try:
        fetch(repo, url, branch)
        result["status"] = "verified"
    except (ValueError, sp.SubprocessError):
        result["status"] = "offline-or-unavailable"
    tip = git(repo, "rev-parse", "--verify", f"refs/remotes/origin/{branch}^{{commit}}", optional=True)
    if not tip and result["status"] == "verified":
        result["status"] = "unavailable"
    if tip:
        ahead, behind = map(int, git(repo, "rev-list", "--left-right", "--count", local + "..." + tip).split())
        result.update(remote=tip, ahead=ahead, behind=behind)
        result["commit"] = tip
    return result


# The manager only holds public catalog metadata. The owner performs every Git operation.
latest = {}
_refreshes = {}
_connections = asyncio.Semaphore(3)


async def refresh(name):
    cached = latest.get(name)
    if cached and "commit" in cached and 0 <= time.time() - cached["checked"] < REFRESH_INTERVAL:
        return cached
    if name not in _refreshes:
        _refreshes[name] = asyncio.create_task(_check_remote(name))
    return await asyncio.shield(_refreshes[name])


async def _check_remote(name):
    try:
        async with _connections:
            process = await asyncio.create_subprocess_exec(
                *AS_USER, "/usr/bin/python3", "-I", "-B", __file__, "refresh", name, stdout=sp.PIPE)
            output, _ = await process.communicate()
        info = json.loads(output) if process.returncode == 0 else {"status": "unavailable"}
        latest[name] = dict(info, checked=int(time.time()))
        return latest[name]
    finally:
        del _refreshes[name]


async def background():
    while True:
        names = repositories()
        for name in names:
            try:
                await refresh(name)
            except OSError:
                latest[name] = {"status": "unavailable"}
            await asyncio.sleep(REFRESH_INTERVAL)
        await asyncio.sleep(60)


async def primary(lower):
    names = [name for name in PRIMARY if checkout(lower / ".repos" / name)]
    return dict(zip(names, await asyncio.gather(*(refresh(name) for name in names))))


def filter_files(repo):
    skipped = bytearray()
    for entry in git(repo, "ls-files", "--stage", "-z").split("\0"):
        if not entry:
            continue
        meta, name = entry.split("\t", 1)
        file = repo / name
        unsafe = False
        if meta.startswith("120000 ") and file.is_symlink():
            link = file.readlink()
            unsafe = link.is_absolute() or not Path(os.path.normpath(file.parent / link)).is_relative_to(repo)
        if not meta.startswith("160000 ") and (unsafe or any(map(EXCLUDED.fullmatch, name.split("/")))):
            file.unlink(missing_ok=True)
            skipped.extend(os.fsencode(name) + b"\0")
    if skipped:
        git(repo, "update-index", "--skip-worktree", "-z", "--stdin", data=skipped)


def snapshot(name, destination, info=None, *, seeded=False):
    # Only a new staging directory or an unpublished pristine overlay. No inherited work.
    source = REPOS / name
    if not valid(name) or REPOS.is_symlink() or not checkout(source):
        raise ValueError("Unknown Linux repository")
    if info is None:
        info = inspect(name)
    tip, branch = info["commit"], info["branch"]
    remote = info.get("remote")
    current = None
    if seeded:
        if not checkout(destination):
            raise ValueError("Missing image checkout")
        current = git(destination, "rev-parse", "HEAD")
        if current == tip and (not remote or git(
                destination, "rev-parse", "--verify", "refs/remotes/origin/" + branch, optional=True) == remote):
            if info["url"] and origin_url(destination) != info["url"]:
                git(destination, "config", "remote.origin.url", info["url"])
            return
        if current != tip:
            git(destination, "update-index", "--refresh")
    else:
        destination.mkdir(mode=0o700)
        git(destination, "init", "--template=")
    commits = [tip] if remote in (None, tip) else [tip, remote]
    git(destination, "fetch", "--update-shallow", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
        "--no-recurse-submodules", str(source), *commits)
    if current != tip:
        git(destination, "read-tree", "-m", "-u", tip)
        if not seeded:
            filter_files(destination)
    # The first reflog entry must represent a move made in the session.
    # A synthetic 0000.. -> tip entry would hide imports committed during this turn from Diff.
    if branch:
        git(destination, "symbolic-ref", "HEAD", "refs/heads/" + branch)
    git(destination, "-c", "core.logAllRefUpdates=false", "update-ref",
        *([] if branch else ["--no-deref"]), "HEAD", tip)
    if info["url"]:
        git(destination, "config", "remote.origin.url", info["url"])
        git(destination, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
    if remote:
        git(destination, "update-ref", "refs/remotes/origin/" + branch, remote)
        git(destination, "config", f"branch.{branch}.remote", "origin")
        git(destination, "config", f"branch.{branch}.merge", "refs/heads/" + branch)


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
    info = await refresh(name)
    if "commit" not in info:
        raise ValueError("Cannot read a committed Linux snapshot")
    IMPORTS.mkdir(mode=0o711, exist_ok=True)
    key = secrets.token_hex(16)
    private = IMPORTS / key
    private.mkdir(mode=0o700)
    try:
        os.chown(private, 1000, 1000)
        process = await asyncio.create_subprocess_exec(
            *AS_USER, "/usr/bin/python3", "-I", "-B", __file__, key, name, json.dumps(info))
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
        return {"name": name, "created": True, **info}
    finally:
        shutil.rmtree(private)


if __name__ == "__main__":
    if os.getuid() != 1000:
        raise PermissionError("Expected the Linux owner")
    action, name, *args = sys.argv[1:]
    if action == "refresh":
        try:
            print(json.dumps(inspect(name)))
        except (OSError, ValueError, sp.SubprocessError):
            print(json.dumps({"status": "unavailable"}))
    elif action == "seed":
        for project, info in json.loads(args[0]).items():
            if "commit" in info:
                snapshot(project, Path(name) / ".repos" / project, info, seeded=True)
    elif re.fullmatch("[a-f0-9]{32}", action) and valid(name):
        snapshot(name, IMPORTS / action / name, json.loads(args[0]))
    else:
        raise ValueError("Invalid Linux import")
