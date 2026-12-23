"""Read-only delivery of committed Git objects from an owned child. Root never runs Git."""
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat

from store import ROOT, identifier

FICLONE = 0x40049409
MAX_BUNDLE = 256 * 1024**2


def inbox(owner):
    root = ROOT / "inbox"
    root.mkdir(exist_ok=True, mode=0o711)
    folder = root / identifier(owner)
    folder.mkdir(exist_ok=True, mode=0o750)
    os.chown(folder, 0, 1000)
    return folder


def current(store, owner, token):
    folder = inbox(owner)
    try:
        record = json.loads((folder / (identifier(token) + ".json")).read_text())
    except FileNotFoundError:
        raise ValueError("Unknown publication in this session") from None
    row = store.get(record["owner"])
    if (not row or row["id"] != record["workspaceSnapshot"] or row["parent"] != owner or
            store.revision(record["owner"]) != record["taskRevision"]):
        raise ValueError("Child assignment changed. Request a fresh publication.")
    return record


def publish(store, owner, request):
    child = store.get(owner)
    if not child or not child["parent"] or not store.get(child["parent"]):
        raise PermissionError("A local parent workspace is required")
    if request["revision"] != store.revision(owner):
        raise ValueError("Assignment changed during publication")
    for field in ("baseCommit", "commit"):
        if not re.fullmatch(r"[a-f0-9]{40}(?:[a-f0-9]{24})?", request[field]):
            raise ValueError("Invalid commit id")
    source = ROOT / "work" / child["id"] / "data" / (identifier(request["file"]) + ".bundle")
    folder = inbox(child["parent"])
    token = secrets.token_hex(16)
    dest = folder / (token + ".bundle")
    fd = os.open(source, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 1000 or not 0 < info.st_size <= MAX_BUNDLE:
            raise ValueError("Expected a regular Git bundle up to 256 MiB")
        with dest.open("xb") as copy:
            fcntl.ioctl(copy.fileno(), FICLONE, fd)
            if os.fstat(copy.fileno()).st_size != info.st_size:
                raise ValueError("Bundle changed during publication")
            os.fchown(copy.fileno(), 0, 1000)
            os.fchmod(copy.fileno(), 0o440)
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    finally:
        os.close(fd)
    record = dict(owner=owner, workspaceSnapshot=child["id"], taskRevision=request["revision"],
                  baseCommit=request["baseCommit"], commit=request["commit"])
    with (folder / (token + ".json")).open("x") as meta:
        meta.write(json.dumps(record))
        os.fchown(meta.fileno(), 0, 1000)
        os.fchmod(meta.fileno(), 0o440)
    return dict(token=token, **record)
