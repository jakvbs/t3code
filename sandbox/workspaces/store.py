"""Persistent workspaces. Only IDs from our database are used to form storage paths."""
import asyncio
from contextlib import ExitStack, asynccontextmanager, contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import sqlite3
import stat
import subprocess as sp
import sys
import threading
import time
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).parent))
from history import directory, regular

ROOT = Path("/var/lib/t3-workspaces")
RUN = Path("/run/t3-workspaces")
HOME = Path("/Users/jakub")
SCOPES = Path("/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/"
              "app-t3code.slice/app-t3code-agents.slice")
SCOPE = re.compile(r"app-t3code-agents-[a-f0-9]{12}\.slice/"
                   r"t3code-([a-zA-Z0-9_-]+)-owner([a-f0-9]{32})-[a-f0-9]{8}\.scope")
USER = ["setpriv", "--no-new-privs", "--reuid=1000", "--regid=1000", "--clear-groups"]

PROFILES = Path(".t3-fork/userdata/providers/antigravity")
LOGINS = (
    Path(".claude/.credentials.json"), Path(".codex/auth.json"), Path(".gemini/oauth_creds.json"),
    Path(".gemini/antigravity-cli/antigravity-oauth-token"), Path(".local/share/opencode/auth.json"),
    Path(".pi/agent/auth.json"), PROFILES / "*" / "antigravity-acp/antigravity-oauth-token",
)
PRIVATE_PATHS = {Path(name) for name in (
    ".codex", ".claude", ".claude.json", ".gemini", ".ssh", ".gnupg", ".test-claude", ".test-codex",
    ".pi", ".bb/pi-bridge-sessions", ".t3/dev/providers", ".t3/userdata/providers",
    ".config/opencode", ".local/share/opencode", ".local/state/opencode", ".cache/opencode",
    ".t3-fork/userdata", ".local/share/legible/session-search",
)}
PRIVATE_PARENTS = {parent for path in PRIVATE_PATHS for parent in path.parents}


class Source(NamedTuple):
    owner: str
    id: str
    revision: str


class StagedVolume(NamedTuple):
    owner: str
    base: Path
    source: Source | None


def run(*args, cancel=None, **kwargs):
    if cancel is None:
        return sp.run(args, check=True, timeout=60, **kwargs)
    if cancel():
        return
    with sp.Popen(args, **kwargs) as process:
        try:
            while not cancel():
                try:
                    if process.wait(timeout=0.1):
                        raise sp.CalledProcessError(process.returncode, args)
                    return
                except sp.TimeoutExpired:
                    continue
        finally:
            if process.returncode is None:
                process.kill()
                process.wait()


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch("[a-f0-9]{32}", value):
        raise ValueError("Invalid owner")
    return value


def private(path, mode=0o700):
    path.mkdir(mode=mode, exist_ok=True)
    os.chown(path, 1000, 1000, follow_symlinks=False)
    return path


def active(owner):
    for path in SCOPES.glob(f"*.slice/t3code-*-owner{identifier(owner)}-*.scope"):
        try:
            if "populated 1" in (path / "cgroup.events").read_text():
                yield path
        except FileNotFoundError:
            continue


@contextmanager
def freeze(parent):
    changed = []
    try:
        for path in active(parent):
            knob = path / "cgroup.freeze"
            if knob.read_text().strip() == "0":
                knob.write_text("1")
                changed.append(knob)
            until = time.monotonic() + 1
            while "frozen 1" not in (path / "cgroup.events").read_text():
                if time.monotonic() >= until:
                    raise TimeoutError("Cannot obtain a consistent parent snapshot")
                time.sleep(0.005)
        yield
    finally:
        for knob in changed:
            try:
                knob.write_text("0")
            except FileNotFoundError:
                pass


def clone_entries(source, folder):
    # Only descend through real directories on the way to an exclusion.
    for entry in folder.iterdir():
        path = entry.relative_to(source)
        if path in PRIVATE_PATHS:
            continue
        if path not in PRIVATE_PARENTS:
            yield path
        elif stat.S_ISDIR(entry.lstat().st_mode):
            yield from clone_entries(source, entry)


def clone(parent, source, target, **kwargs):
    # Copy whole unfiltered subtrees so cp preserves overlay whiteouts and xattrs.
    with freeze(parent):
        entries = list(clone_entries(source, source))
        if entries:
            run("cp", "-a", "--reflink=always", "--parents", "--", *entries, target, cwd=source, **kwargs)


def initialize(base, source, trial, cancel):
    if source and not cancel():
        upper = ROOT / "work" / identifier(source.id) / "upper"
        clone(source.owner, upper, base / "upper", cancel=cancel)
    if not trial and not cancel():
        try:
            run(*USER, sys.executable, "-I", "-B", __file__, HOME, base / "upper",
                stderr=sp.DEVNULL, cancel=cancel)
        except sp.CalledProcessError:
            raise ValueError("Cannot initialize private provider logins from the Linux home") from None


async def background(operation, *args, stop=None):
    worker = asyncio.get_running_loop().run_in_executor(None, operation, *args)
    try:
        await asyncio.shield(worker)
    except asyncio.CancelledError:
        # Cancelling an executor future leaves its thread running. Join even on repeated cancellation.
        if stop is not None:
            stop.set()
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
        raise


def discard(base):
    if os.path.ismount(base / "home"):
        run("umount", base / "home")
    shutil.rmtree(base)


def template_name(value):
    if not isinstance(value, str) or not re.fullmatch("[a-zA-Z0-9_-]{1,80}", value):
        raise ValueError("Invalid template")
    return value


@contextmanager
def optional_directory(home, relative):
    with ExitStack() as stack:
        try:
            fd = stack.enter_context(directory(home, relative))
        except FileNotFoundError:
            fd = None
        yield fd


def login_paths(home):
    for path in LOGINS:
        if "*" not in path.parts:
            yield path
            continue
        with optional_directory(home, PROFILES) as profiles:
            if profiles is not None:
                for name in os.listdir(profiles):
                    if re.fullmatch("[0-9a-f]{64}", name):
                        yield PROFILES / name / path.relative_to(PROFILES / "*")


@contextmanager
def login_parents(home):
    # Validate all existing ancestors before any copy or deletion. Only profiles are optional.
    with directory(home, Path()), ExitStack() as stack:
        parents = {}
        for path in login_paths(home):
            parent = stack.enter_context(optional_directory(home, path.parent))
            if parent is not None:
                parents[path] = parent
        yield parents


def check_image(home, *, clear=False):
    try:
        with login_parents(home) as parents:
            for path, parent in parents.items():
                try:
                    if clear:
                        os.unlink(path.name, dir_fd=parent)
                    else:
                        os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                        raise ValueError("Rebuild the workspace image without provider logins")
                except FileNotFoundError:
                    pass
    except OSError as error:
        raise ValueError("Unsafe workspace image profile") from error


def stage_accounts(home, dest):
    # A missing source cannot trigger rsync deletion. Clear stale logins independently.
    with login_parents(home):
        check_image(dest, clear=True)
        for root in (Path(".claude"), Path(".codex"), Path(".gemini"), PROFILES.parent):
            with optional_directory(home, root) as source:
                if source is None:
                    continue
                excludes = [f"--exclude=/{path.relative_to(root)}" for path in LOGINS
                            if path.is_relative_to(root)]
                with directory(dest, root, create=True) as target:
                    sp.run(["rsync", "-a", "--delete", "--delete-excluded", *excludes, "--",
                            f"/proc/self/fd/{source}/", f"/proc/self/fd/{target}/"],
                           pass_fds=(source, target), check=True)
    check_image(dest)


def seed_logins(home, upper):
    with login_parents(home) as parents, ExitStack() as stack:
        sources = {}
        for path, profile in parents.items():
            try:
                sources[path] = stack.enter_context(regular(profile, path.name))
            except FileNotFoundError:
                continue
        for path, source in sources.items():
            with directory(upper, path.parent, create=True) as target:
                fd = os.open(path.name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=target)
                with os.fdopen(fd, "wb") as login:
                    shutil.copyfileobj(source, login)


class Store:
    def __init__(self):
        self.image = template_name((ROOT / "current").read_text().strip())
        self.trial = self.image == "check"
        self.lower = ROOT / "images" / self.image / "home"
        check_image(self.lower)
        self.db = sqlite3.connect(ROOT / "workspaces.db")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS workspaces(
            id TEXT PRIMARY KEY, image TEXT NOT NULL, owner TEXT UNIQUE NOT NULL,
            parent TEXT, created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS retired(owner TEXT PRIMARY KEY, successor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS revisions(owner TEXT PRIMARY KEY, revision TEXT NOT NULL);
        """)

        stale = self.db.execute("SELECT image FROM workspaces WHERE image != ? LIMIT 1",
                                (self.image,)).fetchone()
        if stale:
            self.db.close()
            self.require_current(stale)

    def require_current(self, row):
        if row["image"] != self.image:
            raise ValueError("Workspace does not match the current image. Start with a fresh registry.")

    def revision(self, owner):
        row = self.db.execute("SELECT revision FROM revisions WHERE owner=?", (owner,)).fetchone()
        return row[0] if row else owner

    def assign(self, owner, parent, predecessor, revision):
        if revision is not None:
            identifier(revision)
        row = self.prepare(owner, parent, predecessor)
        if revision and revision != self.revision(owner):
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO revisions VALUES(?, ?)", (owner, revision))
            self.context(row)
        return row

    def context(self, row, revision=None):
        path = RUN / row["owner"] / "session"
        temporary = path / ".context"
        temporary.write_text(json.dumps(dict(workspaceSnapshot=row["id"], image=row["image"],
                                             taskRevision=revision or self.revision(row["owner"]))))
        temporary.chmod(0o444)
        temporary.replace(path / "context.json")

    def get(self, owner):
        row = self.db.execute("SELECT * FROM workspaces WHERE owner=?", (identifier(owner),)).fetchone()
        if row:
            self.require_current(row)
        return row

    def resumable(self, owner):
        current = self.get(owner)
        if not current and self.db.execute("SELECT 1 FROM retired WHERE owner=?", (owner,)).fetchone():
            raise ValueError("Workspace transferred to a successor")
        return current

    def restore(self, owner):
        current = self.resumable(owner)
        if not current:
            raise ValueError("Unknown workspace owner")
        return self.mount(current)

    def source(self, parent):
        row = self.get(parent) if parent else None
        return Source(parent, row["id"], self.revision(parent)) if row else None

    def project(self, owner, cwd):
        # Some providers start in HOME and receive cwd later, over their protocol.
        name = RUN / owner / "session/project"
        name.write_text(str(cwd))
        name.chmod(0o444)

    @contextmanager
    def install(self, staged, parent, revision, cwd, check_client):
        owner, base, source = staged

        def validate():
            check_client()
            if self.resumable(owner) or self.source(parent) != source:
                raise ValueError("Workspace assignment changed during preparation")

        validate()
        alias = RUN / owner
        alias.mkdir(mode=0o755)
        identity = alias.lstat()
        try:
            row = self.mount(dict(id=base.name, image=self.image, owner=owner, parent=parent,
                                  created=int(time.time())), mounted=True, revision=revision)
            if revision and cwd:
                self.project(owner, cwd)
            yield row

            # Entry may start a network. Keep all awaits outside the registry transaction.
            validate()
            if not os.path.samestat(identity, alias.lstat()):
                raise ValueError("Workspace alias changed during preparation")
            with self.db:
                self.db.execute("INSERT INTO workspaces VALUES(:id,:image,:owner,:parent,:created)", row)
                if revision and revision != owner:
                    self.db.execute("INSERT INTO revisions VALUES(?, ?)", (owner, revision))
        finally:
            if not self.registered(base) and alias.exists() and os.path.samestat(identity, alias.lstat()):
                shutil.rmtree(alias)

    def registered(self, base):
        return self.db.execute("SELECT 1 FROM workspaces WHERE id=?", (base.name,)).fetchone()

    def prepare(self, owner, parent=None, predecessor=None):
        current = self.resumable(owner)
        if current:
            if predecessor and not self.db.execute(
                    "SELECT 1 FROM retired WHERE owner=? AND successor=?",
                    (identifier(predecessor), owner)).fetchone():
                raise ValueError("Session already has another workspace")
            return self.mount(current)
        if predecessor:
            if parent:
                self.get(parent)
            old = self.get(predecessor)
            if (not parent or not old or old["parent"] != identifier(parent)
                    or any(active(predecessor))):
                raise ValueError("Expected a stopped child owned by this coordinator")
            # Revoke the server-side view before committing the transfer. If
            # this transaction fails the old session can safely mount it again.
            for entry in ("home", "data"):
                (RUN / predecessor / entry).unlink(missing_ok=True)
            with self.db:
                self.db.execute("INSERT INTO retired VALUES(?,?)", (predecessor, owner))
                self.db.execute("UPDATE workspaces SET owner=? WHERE id=?", (owner, old["id"]))
            return self.mount(self.get(owner))
        raise ValueError("New workspace requires a staged volume")

    @asynccontextmanager
    async def volume(self, owner, source, check_client):
        key = secrets.token_hex(16)
        base = ROOT / "work" / key
        base.mkdir(mode=0o711)
        try:
            private(base / "data")
            private(base / "upper")
            (base / "overlay").mkdir(mode=0o700)
            (base / "home").mkdir(mode=0o700)
            stop = threading.Event()

            def cancelled():
                if stop.is_set():
                    return True
                check_client()
                return False

            try:
                async with asyncio.timeout(60):
                    await background(initialize, base, source, self.trial, cancelled, stop=stop)
            except TimeoutError as error:
                raise TimeoutError(str(error) or "Workspace initialization timed out") from None
            check_client()
            await background(self.mount_home, base)
            yield StagedVolume(owner, base, source)
        finally:
            # Even an interruption immediately after commit must leave the registered volume intact.
            if not self.registered(base):
                await background(discard, base)

    async def seed(self, base, seeds):
        process = await asyncio.create_subprocess_exec(
            *USER, sys.executable, "-I", "-B", Path(__file__).with_name("catalog.py"),
            "seed", base / "home", json.dumps(seeds), start_new_session=True)
        try:
            async with asyncio.timeout(60):
                if await process.wait():
                    raise RuntimeError("Cannot initialize workspace repositories")
        finally:
            # Stop the helper and its Git children before discarding the unpublished overlay.
            if process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await process.wait()

    def mount_home(self, base):
        if not os.path.ismount(base / "home"):
            run("mount", "-t", "overlay", "overlay", "-o",
                f"lowerdir={self.lower},upperdir={base}/upper,workdir={base}/overlay,"
                "userxattr,nodev,nosuid", base / "home")

    def mount(self, row, *, mounted=False, revision=None):
        self.require_current(row)
        base = ROOT / "work" / identifier(row["id"])
        if not mounted:
            self.mount_home(base)
        # Server file watchers may resolve the alias to this volume. Give
        # operations on that path a trusted way back to its sole owner.
        if not (base / "owner").is_file() or (base / "owner").read_text() != row["owner"]:
            temporary = base / ".owner"
            temporary.write_text(row["owner"])
            temporary.chmod(0o444)
            temporary.replace(base / "owner")
        alias = RUN / row["owner"]
        alias.mkdir(mode=0o755, exist_ok=True)
        for name in ("tmp", "shm", "runtime"):
            private(alias / name)
        (alias / "session").mkdir(exist_ok=True)
        self.context(row, revision)
        for entry in ("home", "data"):
            path = alias / entry
            if not path.is_symlink():
                path.symlink_to(base / entry)
            if path.readlink() != base / entry:
                raise ValueError("Stale workspace alias")
        private(ROOT / "output" / row["owner"])
        return dict(row)


if __name__ == "__main__":
    if sys.argv[1] == "stage-accounts":
        dest = Path(sys.argv[2])
        if (os.getuid() != 1000 or Path.home() != HOME or dest.resolve(strict=True) != dest
                or not re.fullmatch(r"/var/lib/t3-seed\.[A-Za-z0-9]{8}/home", str(dest))):
            raise ValueError("Use image.sh with an unpublished staging directory as the Linux owner")
        stage_accounts(HOME, dest)
    else:
        seed_logins(Path(sys.argv[1]), Path(sys.argv[2]))
