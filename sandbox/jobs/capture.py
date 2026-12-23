"""Non-PTY output tap. The provider keeps the original bytes and the command's exit status."""
import codecs
import ctypes
import hashlib
import os
import re
import select
import sqlite3
import sys
import time

# Each job retains the most recent 128 KiB / 256 chunks. Never persist argv or env.
MAX_BYTES = 128 * 1024
MAX_JOBS = 512
MAX_CHUNKS = 256
SCOPE = re.compile(r"/t3code-(codex|pi|claude|acp|opencode)-owner([0-9a-f]{32})-[0-9a-f]{8}\.scope/job\.([a-zA-Z0-9_:.-]{1,140})\.[A-Za-z0-9]{12}$")


def identity():
    with open("/proc/self/cgroup") as f:
        path = "/sys/fs/cgroup" + f.read().strip().removeprefix("0::")
    match = SCOPE.search(path)
    if not match:
        raise ValueError("No owned job")
    inode = os.stat(path + "/cgroup.kill").st_ino
    leader = int(sys.argv[2])
    name, pid = None, leader
    with open(path + "/cgroup.procs") as procs:
        for member in procs:
            try:
                candidate = int(member)
                with open(f"/proc/{candidate}/comm",errors="replace") as f:
                    label = f.read(48).strip()
                if label and label not in ("t3-log", "setsid") and candidate != os.getpid():
                    if candidate == leader or label not in ("bash", "sh"):
                        pid, name = candidate, label
                    if candidate != leader:
                        break
            except OSError:
                continue
    return (hashlib.sha256(f"{path}#{inode}".encode()).hexdigest()[:32], *match.groups(), pid, name)


def connect(path):
    # journal_mode is a database-wide change. On the first simultaneous stdout/stderr
    # writers SQLite may return BUSY immediately, even with a busy_timeout.
    db = sqlite3.connect(path, timeout=0.12)
    until = time.monotonic() + 0.3
    while True:
        try:
            configure(db)
            return db
        except sqlite3.Error as error:
            if time.monotonic() >= until or getattr(error, "sqlite_errorcode", 0) & 255 not in (
                    sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                db.close()
                raise
            time.sleep(0.005)


def configure(db):
    db.execute("PRAGMA trusted_schema = OFF")
    if db.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
        db.execute("PRAGMA journal_mode = WAL")
    db.execute("PRAGMA synchronous = NORMAL")
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("PRAGMA journal_size_limit = 4194304")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS jobs(
            id TEXT PRIMARY KEY, agent TEXT, owner TEXT, call_id TEXT, pid INTEGER, name TEXT,
            started INTEGER, updated INTEGER, total INTEGER DEFAULT 0, dropped INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS by_owner ON jobs(owner, updated DESC);
        CREATE INDEX IF NOT EXISTS by_age ON jobs(updated DESC);
        CREATE TABLE IF NOT EXISTS chunks(
            seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT REFERENCES jobs(id) ON DELETE CASCADE,
            stream TEXT, body BLOB, pos INTEGER);
        CREATE INDEX IF NOT EXISTS by_job ON chunks(job, seq);
    """)


def append(db, job, stream, body, dropped):
    now = time.time_ns() // 1_000_000
    with db:
        inserted = db.execute("INSERT OR IGNORE INTO jobs(id,agent,owner,call_id,pid,name,started,updated) VALUES(?,?,?,?,?,?,?,?)",
                              (*job, now, now)).rowcount
        if inserted:
            db.execute("DELETE FROM jobs WHERE id IN (SELECT id FROM jobs ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET ?)",
                       (MAX_JOBS,))
        if not body and not dropped:
            return
        total, = db.execute("UPDATE jobs SET updated=?, total=total+?, dropped=dropped+? WHERE id=? RETURNING total",
                            (now, len(body), dropped, job[0])).fetchone()
        if body:
            db.execute("INSERT INTO chunks(job,stream,body,pos) VALUES(?,?,?,?)", (job[0], stream, body, total))
            db.execute("""DELETE FROM chunks WHERE job=? AND
                (pos-length(body) < ? OR seq <= (SELECT seq FROM chunks WHERE job=? ORDER BY seq DESC LIMIT 1 OFFSET ?))""",
                       (job[0], total - MAX_BYTES, job[0], MAX_CHUNKS))


def main():
    os.umask(0o077)
    os.closerange(3, 1048576)
    ctypes.CDLL(None).prctl(15, b"t3-log", 0, 0, 0)
    db = None
    dropped = 0
    queue = bytearray()
    last_try = 0
    stream = sys.argv[1]
    utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
    while True:
        chunk = os.read(0, 16384)
        if chunk:
            data = memoryview(chunk)
            while data:
                data = data[os.write(1, data):]
            queue.extend(chunk)
            if len(queue) < 16384 and select.select([0], [], [], 0.02)[0]:
                continue
        try:
            if db is None and (not chunk or time.monotonic() - last_try > 0.5):
                last_try = time.monotonic()
                job = identity()
                db = connect(os.environ["T3_JOB_DB"])
            # A terminal glyph may cross two writes or two browser polls.
            # Only the stored copy is decoded. The forwarded file descriptors stay byte-exact.
            body = utf8.decode(queue, final=not chunk).encode()
            if db is not None:
                append(db, job, stream, body, dropped)
                dropped = 0
            else:
                dropped += len(queue)
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            # A full, busy or missing log database must not abort the user's command.
            dropped += len(queue)
            if db is not None:
                db.close()
                db = None
        queue.clear()
        if not chunk:
            break
    if db is not None:
        db.close()


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass
