"""Non-PTY output tap. The provider keeps the original bytes and the command's exit status."""
import codecs
import ctypes
import fcntl
import hashlib
import os
import queue
import re
import select
import sqlite3
import sys
import termios
import threading
import time

# Each job retains the most recent 128 KiB / 256 chunks. Never persist argv or env.
MAX_BYTES = 128 * 1024
MAX_JOBS = 512
MAX_CHUNKS = 256
WRITER_GRACE = 1.25
WRITE_IDLE = 2.0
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


def forward(chunk):
    data = memoryview(chunk)
    while data:
        # Wait for the consumer or command exit. A consumer waiting for us
        # before reading a full pipe must not hold the supervisor forever.
        _, writable, _ = select.select([3], [1], [])
        if not writable and not select.select([], [1], [], WRITE_IDLE)[1]:
            return len(data)
        data = data[os.write(1, data[:select.PIPE_BUF]):]
        if not writable:
            os.write(3, b"+")  # Renew the drain timeout after backpressure clears.
    return 0


def log(messages):
    db = None
    dropped = 0
    last_try = 0
    stream = sys.argv[1]
    utf8 = codecs.getincrementaldecoder("utf-8")(errors="replace")
    while True:
        chunk, final, incomplete, flushed = messages.get()
        dropped += incomplete
        try:
            if db is None and (final or time.monotonic() - last_try > 0.5):
                last_try = time.monotonic()
                job = identity()
                db = connect(os.environ["T3_JOB_DB"])
            # A terminal glyph may cross two writes or two browser polls.
            # Only the stored copy is decoded. The forwarded file descriptors stay byte-exact.
            body = utf8.decode(chunk, final=final).encode()
            if db is not None:
                append(db, job, stream, body, dropped)
                dropped = 0
            else:
                dropped += len(chunk)
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
            # A full, busy or missing log database must not abort the user's command.
            dropped += len(chunk)
            if db is not None:
                db.close()
                db = None
        if final and db is not None:
            db.close()
        if flushed:
            flushed.set()
        if final:
            return


def enqueue(messages, batch, dropped, final, drained):
    # Only the pump adds batches. Prefer recent output when history falls behind.
    if messages.full():
        try:
            old, _, lost, _ = messages.get_nowait()
            dropped += len(old) + lost
        except queue.Empty:
            pass
    flushed = threading.Event() if drained or final else None
    messages.put_nowait((batch, final, dropped, flushed))
    if flushed:
        flushed.wait(1.0 if dropped else 0.4)


def main():
    os.umask(0o077)
    libc = ctypes.CDLL(None)
    libc.prctl(15, b"t3-log", 0, 0, 0)
    # A slow SQLite writer can cost log history, never provider bytes.
    messages = queue.Queue(maxsize=32)
    try:
        threading.Thread(target=log, args=(messages,), daemon=True).start()
    except RuntimeError:
        messages = None
    poll = select.poll()
    poll.register(0, select.POLLIN)
    poll.register(3, select.POLLIN)
    os.write(3, b"1" if sys.argv[1] == "stdout" else b"2")
    remaining = deadline = None
    forwarding = True
    batch = bytearray()
    while True:
        if remaining is None:
            timeout = None if deadline is None else max(0, (deadline - time.monotonic()) * 1000)
            events = dict(poll.poll(timeout))
            if 3 in events:
                # Process substitutions may still be filtering the command's output.
                poll.unregister(3)
                deadline = time.monotonic() + WRITER_GRACE
            if deadline is not None and time.monotonic() >= deadline:
                # Bound continuous writers but finish bytes already in the pipe.
                remaining = int.from_bytes(fcntl.ioctl(0, termios.FIONREAD, bytes(4)), sys.byteorder)
            elif 0 not in events:
                continue
        chunk = os.read(0, 16384 if remaining is None else min(remaining, 16384))
        if remaining is not None:
            remaining -= len(chunk)
        missed = forward(chunk) if forwarding and chunk else 0
        batch.extend(chunk)
        drained = remaining == 0 or bool(missed)
        final = not chunk and remaining is None
        dropped = 0
        if not (drained or final) and len(batch) < 16384 and (remaining is not None or poll.poll(20)):
            continue
        if forwarding and (drained or final):
            os.close(1)
            final = final or dict(poll.poll(0)).get(0) == select.POLLHUP
            if not missed:
                ack = b"O" if sys.argv[1] == "stdout" else b"E"
                os.write(3, ack if final else ack.lower())
            dropped = missed or int(not final)

        if messages is not None:
            enqueue(messages, batch, dropped, final, drained)
        batch = bytearray()
        if final:
            return
        if drained:
            # Release the supervisor only after switching to log-only mode.
            libc.prctl(1, 0, 0, 0, 0)  # Clear PR_SET_PDEATHSIG for background writers.
            if deadline is None:  # The consumer stalled inside forward() before poll saw exit.
                poll.unregister(3)
            os.close(3)
            forwarding = False
            remaining = deadline = None


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass
