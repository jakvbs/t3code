"""Persistent workspaces. Only IDs from our database are used to form storage paths."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess as sp
import time

ROOT = Path("/var/lib/t3-workspaces")
RUN = Path("/run/t3-workspaces")
HOME = Path("/Users/jakub")
SCOPES = Path("/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/"
              "app-t3code.slice/app-t3code-agents.slice")
SCOPE = re.compile(r"app-t3code-agents-[a-f0-9]{12}\.slice/"
                   r"t3code-([a-zA-Z0-9_-]+)-owner([a-f0-9]{32})-[a-f0-9]{8}\.scope")
USER = ["setpriv", "--no-new-privs", "--reuid=1000", "--regid=1000", "--clear-groups"]


def run(*args, **kwargs):
    return sp.run(args, check=True, timeout=60, **kwargs)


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


def clone(parent, source, target):
    # Copy only the overlay delta, including whiteouts and directory xattrs.
    # A provider's OAuth state, transcript and per-thread configuration never descend.
    with freeze(parent):
        entries = [item for item in source.iterdir()
                   if item.name not in (".codex", ".claude", ".claude.json", ".gemini",
                                        ".ssh", ".gnupg", ".test-claude", ".test-codex")]
        if entries:
            run("cp", "-a", "--reflink=always", "--", *entries, target)
        providers = target / ".t3-fork/userdata"
        # Exclude this entire branch without dereferencing any user symlinks.
        if (target / ".t3-fork").is_dir() and not (target / ".t3-fork").is_symlink():
            if providers.is_symlink() or providers.exists():
                providers.rename(target.parent / "discarded-provider-state")


class Store:
    def __init__(self):
        self.image = (ROOT / "current").read_text().strip()
        if not re.fullmatch("[a-zA-Z0-9_-]{1,80}", self.image):
            raise ValueError("Invalid template")
        self.trial = self.image == "check"
        self.db = sqlite3.connect(ROOT / "workspaces.db")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS workspaces(
            id TEXT PRIMARY KEY, image TEXT NOT NULL, owner TEXT UNIQUE NOT NULL,
            parent TEXT, created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS retired(owner TEXT PRIMARY KEY, successor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS revisions(owner TEXT PRIMARY KEY, revision TEXT NOT NULL);
        """)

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

    def context(self, row):
        path = RUN / row["owner"] / "session"
        temporary = path / ".context"
        temporary.write_text(json.dumps(dict(workspaceSnapshot=row["id"], image=row["image"],
                                             taskRevision=self.revision(row["owner"]))))
        temporary.chmod(0o444)
        temporary.replace(path / "context.json")

    def get(self, owner):
        return self.db.execute("SELECT * FROM workspaces WHERE owner=?",
                               (identifier(owner),)).fetchone()

    def prepare(self, owner, parent=None, predecessor=None):
        current = self.get(owner)
        if current:
            if predecessor and not self.db.execute(
                    "SELECT 1 FROM retired WHERE owner=? AND successor=?",
                    (identifier(predecessor), owner)).fetchone():
                raise ValueError("Session already has another workspace")
            return self.mount(current)
        if self.db.execute("SELECT 1 FROM retired WHERE owner=?", (owner,)).fetchone():
            raise ValueError("Workspace transferred to a successor")
        if predecessor:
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
        inherited = self.get(parent) if parent else None
        image = inherited["image"] if inherited else self.image
        key = secrets.token_hex(16)
        base = ROOT / "work" / key
        base.mkdir(mode=0o711)
        private(base / "data")
        private(base / "upper")
        (base / "overlay").mkdir(mode=0o700)
        (base / "home").mkdir(mode=0o700)
        if inherited:
            clone(parent, ROOT / "work" / inherited["id"] / "upper", base / "upper")
        with self.db:
            self.db.execute("INSERT INTO workspaces VALUES(?,?,?,?,?)",
                            (key, image, owner, parent, int(time.time())))
        return self.mount(self.get(owner))

    def mount(self, row):
        if (row["image"] == "check") != self.trial:
            raise PermissionError("Template profile mismatch")
        base = ROOT / "work" / row["id"]
        lower = ROOT / "images" / row["image"] / "home"
        if not os.path.ismount(base / "home"):
            run("mount", "-t", "overlay", "overlay", "-o",
                f"lowerdir={lower},upperdir={base}/upper,workdir={base}/overlay,"
                "userxattr,nodev,nosuid", base / "home")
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
        self.context(row)
        for entry in ("home", "data"):
            path = alias / entry
            if not path.is_symlink():
                path.symlink_to(base / entry)
            if path.readlink() != base / entry:
                raise ValueError("Stale workspace alias")
        private(ROOT / "output" / row["owner"])
        return dict(row)
