"""Move indexed Pi and Antigravity transcripts without transferring provider profiles."""
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import tarfile

INDEX = ".local/share/legible/session-search/index.db"
PI = "/.pi/agent/sessions"
BB = "/.bb/pi-bridge-sessions/*.jsonl"
T3 = [f"/.t3/{variant}/providers/antigravity/*/antigravity-acp" for variant in ("userdata", "dev")]
LOG = "/brain/*/.system_generated/logs/transcript.jsonl"
PROFILES = [*T3, "/.t3-fork/userdata/providers/antigravity/*/antigravity-acp",
            "/.gemini/antigravity", "/.gemini/antigravity-acp", "/.gemini/antigravity-cli"]
CHUNK = 64 * 1024


def classify(name):
    if (any(part in ("", ".", "..") for part in name.split("/")) or
            re.search(r"[\\\x00-\x1f\x7f]", name)):
        raise ValueError("Invalid relative path")
    # Anchor every glob. Path.match with a relative pattern also accepts arbitrary prefixes.
    path = Path("/") / name
    if (path.is_relative_to(PI) and path.suffix == ".jsonl") or path.match(BB):
        return "pi"
    if any(path.match(profile + LOG) for profile in PROFILES):
        return "agy"
    if any(path.match(profile + "/conversation_summaries.db") for profile in T3):
        return "summary"
    raise ValueError("Unexpected history path")


@contextmanager
def directory(home, relative, create=False):
    # Pin every parent. O_NOFOLLOW on the leaf alone cannot prevent redirection.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(home, flags)
    try:
        for part in relative.parts:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@contextmanager
def regular(parent, leaf):
    fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(fd)
        raise ValueError("Expected a regular file with a single link")
    with os.fdopen(fd, "rb") as source:
        yield source


def indexed(home):
    index = home / INDEX
    if index.resolve(strict=True) != index or not index.is_file() or index.stat().st_nlink != 1:
        raise ValueError("Expected a regular session-search index")
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT path, harness FROM files WHERE harness IN ('agy', 'pi') ORDER BY path")
        names = []
        prefix = str(home) + "/"
        for path, harness in rows:
            if not isinstance(path, str) or not path.startswith(prefix):
                raise ValueError("Indexed path outside the home directory")
            name = path.removeprefix(prefix)
            if classify(name) != harness:
                raise ValueError("Mismatched transcript harness")
            names.append(name)
    if not names:
        raise ValueError("No indexed Pi or Antigravity transcripts")
    return names


def checksum(name, source, output=None):
    digest = hashlib.sha256(name.encode() + b"\0")
    while chunk := source.read(CHUNK):
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    return digest.hexdigest()


class Proof:
    def __init__(self):
        self.counts = dict(agy=0, pi=0, bytes=0)
        self.digest = hashlib.sha256()

    def add(self, name, size, digest):
        kind = classify(name)
        self.counts[kind] = self.counts.get(kind, 0) + 1
        self.counts["bytes"] += size
        self.digest.update(bytes.fromhex(digest))

    def result(self):
        return dict(self.counts, sha256=self.digest.hexdigest())


def export(home, output):
    names = indexed(home)
    proof = Proof()
    with tarfile.open(fileobj=output, mode="w|", bufsize=CHUNK) as archive:
        for name in names:
            path = Path(name)
            with directory(home, path.parent) as parent, regular(parent, path.name) as source:
                info = os.fstat(source.fileno())
                digest = checksum(name, source)
                source.seek(0)
                member = tarfile.TarInfo(name)
                member.mode = 0o600
                member.size = info.st_size
                member.mtime = info.st_mtime_ns // 10**9
                member.pax_headers = {"T3.files": str(len(names)), "T3.sha256": digest,
                                      "T3.mtime_ns": str(info.st_mtime_ns)}
                archive.addfile(member, source)
                if info.st_ctime_ns != os.fstat(source.fileno()).st_ctime_ns:
                    raise ValueError("Transcript changed during export")
                proof.add(name, info.st_size, digest)
    return proof.result()


def install(home, name, source, mtime_ns, expected=None, verify=False):
    path = Path(name)
    with directory(home, path.parent, create=not verify) as parent:
        try:
            os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            if verify:
                raise
        else:
            with regular(parent, path.name) as existing:
                digest = checksum(name, source)
                if digest != checksum(name, existing) or (expected and digest != expected):
                    raise ValueError("Existing history differs from source")
                return digest

        # A concurrent creator wins. An interruption can never expose a partial transcript.
        tmp = ".history-" + secrets.token_hex(16)
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as target:
                digest = checksum(name, source, target)
                if expected and digest != expected:
                    raise ValueError("Bad transcript checksum")
                if expected is None and os.fstat(source.fileno()).st_mtime_ns != mtime_ns:
                    raise ValueError("History changed during staging")
                target.flush()
                os.utime(fd, ns=(mtime_ns, mtime_ns))
            os.link(tmp, path.name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
            return digest
        finally:
            os.unlink(tmp, dir_fd=parent)


def receive(home, source, verify=False):
    proof = Proof()
    last, total, count = "", None, 0
    with tarfile.open(fileobj=source, mode="r|", bufsize=CHUNK) as archive:
        for member in archive:
            headers = member.pax_headers
            if (member.type != tarfile.REGTYPE or member.issparse() or member.linkname or member.size < 0 or
                    member.name <= last or classify(member.name) not in ("pi", "agy") or
                    not re.fullmatch("[0-9a-f]{64}", headers.get("T3.sha256", ""))):
                raise ValueError("Invalid transcript entry")
            if total is None:
                total = int(headers["T3.files"])
            count += 1
            if count > total or str(total) != headers["T3.files"]:
                raise ValueError("Invalid transcript count")
            with archive.extractfile(member) as stream:
                digest = install(home, member.name, stream, int(headers["T3.mtime_ns"]),
                                 headers["T3.sha256"], verify)
            proof.add(member.name, member.size, digest)
            last = member.name
    if count != total:
        raise ValueError("Incomplete history transfer")
    return proof.result()


def image_paths(home):
    # The Linux index may predate migration. Walk only the new transcript roots.
    patterns = [PI + "/*.jsonl", BB, *(profile + LOG for profile in T3)]
    parents = {parent for pattern in patterns for parent in Path(pattern).parents}

    def fail(error):
        raise error

    for folder, dirs, files, _ in os.fwalk(home, onerror=fail):
        base = Path("/") / Path(folder).relative_to(home)
        if not base.is_relative_to(PI):
            dirs[:] = [d for d in dirs if any((base / d).match(pattern) for pattern in parents)]
        for leaf in files:
            path = base / leaf
            if ((base.is_relative_to(PI) and path.suffix == ".jsonl") or
                    any(path.match(pattern) for pattern in patterns)):
                yield str(path.relative_to("/"))


def stage(home, dest, summaries=None):
    names = sorted(image_paths(home) if summaries is None else summaries.splitlines())
    if summaries is not None and (not names or len(set(names)) != len(names)):
        raise ValueError("Expected a non-empty list of distinct summary databases")
    allowed = ("pi", "agy") if summaries is None else ("summary",)
    if any(classify(name) not in allowed for name in names):
        raise ValueError("Unexpected staging path")
    proof = Proof()
    for name in names:
        path = Path(name)
        with directory(home, path.parent) as parent, regular(parent, path.name) as source:
            if summaries is not None:
                siblings = os.listdir(parent)
                if (not source.peek(16).startswith(b"SQLite format 3\0") or
                        any(path.name + ext in siblings for ext in ("-wal", "-shm", "-journal"))):
                    raise ValueError("Expected a closed, checkpointed summary database")
            info = os.fstat(source.fileno())
            digest = install(dest, name, source, info.st_mtime_ns)
            proof.add(name, info.st_size, digest)
    return proof.result()


def main(args):
    home = Path.home()
    if args == ["export"] and not sys.stdout.isatty():
        return export(home, sys.stdout.buffer)
    if os.getuid() != 1000 or home != Path("/Users/jakub"):
        raise ValueError("Run as the Linux owner")
    if args in (["import"], ["verify"]):
        return receive(home, sys.stdin.buffer, verify=args == ["verify"])
    if (len(args) == 2 and args[0] in ("stage", "summaries", "verify") and
            re.fullmatch(r"/var/lib/t3-seed\.[A-Za-z0-9]{8}", args[1])):
        dest = Path(args[1]) / "home"
        if dest.resolve(strict=True) != dest:
            raise ValueError("Expected an unpublished staging directory")
        if args[0] == "verify":
            return receive(dest, sys.stdin.buffer, verify=True)
        return stage(home, dest, sys.stdin.read() if args[0] == "summaries" else None)
    raise ValueError("Usage: history.py export | import | verify [STAGE] (use image.sh for staging)")


if __name__ == "__main__":
    try:
        print(json.dumps(main(sys.argv[1:])), file=sys.stderr)
    except (OSError, ValueError, KeyError, sqlite3.Error, tarfile.TarError) as error:
        sys.exit(f"History transfer failed: {error}")
