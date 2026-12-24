"""Offline migration checks. All homes, databases and archives are synthetic."""
from contextlib import closing
import hashlib
from io import BytesIO
import os
from pathlib import Path
import sqlite3
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import history

PI = ".pi/agent/sessions/--project--/subagent/run-1/run-0/session.jsonl"
BB = ".bb/pi-bridge-sessions/pi.jsonl"
PROFILE = ".t3/userdata/providers/antigravity/p/antigravity-acp"
SUMMARY = PROFILE + "/conversation_summaries.db"
LOG = "/brain/abc/.system_generated/logs/transcript.jsonl"


def write(home, name, data=b'{"message":"fixture"}\n'):
    path = home / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def files(home):
    return {str(p.relative_to(home)): p.read_bytes() for p in home.rglob("*") if p.is_file()}


def archive(name, kind=tarfile.REGTYPE, count=1):
    output = BytesIO()
    with tarfile.open(fileobj=output, mode="w") as tar:
        member = tarfile.TarInfo(name)
        member.type = kind
        data = b"fixture"
        member.size = len(data)
        member.pax_headers = {"T3.files": str(count), "T3.mtime_ns": "1000",
                              "T3.sha256": hashlib.sha256(name.encode() + b"\0" + data).hexdigest()}
        tar.addfile(member, BytesIO(data))
    return output.getvalue()


class History(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.mac = self.root / "mac"
        self.guest = self.root / "linux"
        self.guest.mkdir()
        index = self.mac / ".local/share/legible/session-search/index.db"
        index.parent.mkdir(parents=True)
        self.db = sqlite3.connect(index)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE files(path TEXT PRIMARY KEY, harness TEXT)")

    def index(self, name, harness):
        with self.db:
            self.db.execute("INSERT INTO files VALUES (?,?)", (str(self.mac / name), harness))

    def test_round_trip(self):
        names = [PI, BB, ".pi/agent/sessions/direct.jsonl", PROFILE + LOG,
                 PROFILE.replace("userdata", "dev") + LOG, PROFILE.replace(".t3", ".t3-fork") + LOG,
                 *[".gemini/" + app + LOG for app in ("antigravity", "antigravity-cli", "antigravity-acp")]]
        expected = {}
        for name in names:
            self.index(name, "pi" if name in names[:3] else "agy")
            expected[name] = name.encode() * (20000 if name == PI else 1)
            write(self.mac, name, expected[name])
        write(self.mac, ".pi/agent/sessions/unindexed.jsonl")
        write(self.mac, SUMMARY)
        self.index(".codex/ignored.jsonl", "codex")
        stream = BytesIO()
        result = history.export(self.mac, stream)
        digest = hashlib.sha256()
        for name, data in sorted(expected.items()):
            digest.update(hashlib.sha256(name.encode() + b"\0" + data).digest())
        self.assertEqual(result, dict(agy=6, pi=3, bytes=sum(map(len, expected.values())), sha256=digest.hexdigest()))
        with tarfile.open(fileobj=BytesIO(stream.getvalue())) as tar:
            self.assertEqual(tar.getnames(), sorted(expected))
        with self.assertRaises(FileNotFoundError):
            history.receive(self.guest, BytesIO(stream.getvalue()), verify=True)
        self.assertEqual(list(self.guest.iterdir()), [])
        self.assertEqual(history.receive(self.guest, BytesIO(stream.getvalue())), result)
        self.assertEqual(files(self.guest), expected)
        saved = self.guest / PI
        self.assertEqual(saved.stat().st_mtime_ns, (self.mac / PI).stat().st_mtime_ns)
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)
        os.utime(saved, ns=(1000, 1000))
        for verify in (False, True):
            self.assertEqual(history.receive(self.guest, BytesIO(stream.getvalue()), verify), result)
            self.assertEqual(saved.stat().st_mtime_ns, 1000)

    def test_untrusted_names_and_links(self):
        for name in ("../escape", "/.pi/agent/sessions/x.jsonl", ".pi/agent/sessions/../../auth.jsonl",
                     ".bb/pi-bridge-sessions/nested/secret.jsonl", "other/" + BB, ".t3/userdata/secrets",
                     ".gemini/antigravity/brain/id/logs/transcript.jsonl", SUMMARY):
            with self.subTest(name=name), self.assertRaises(ValueError):
                history.receive(self.guest, BytesIO(archive(name)))
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.DIRTYPE):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                history.receive(self.guest, BytesIO(archive(PI, kind)))
        self.assertEqual(list(self.guest.iterdir()), [])
        for name, harness in ((SUMMARY, "agy"), (PI, "agy"), ("../" + PI, "pi"), ("other/" + BB, "pi")):
            write(self.mac, name, b"sensitive")
            self.index(name, harness)
            output = BytesIO()
            with self.subTest(name=name), self.assertRaises(ValueError):
                history.export(self.mac, output)
            self.assertEqual(output.getvalue(), b"")
            self.db.execute("DELETE FROM files")

    def test_source_and_destination_aliases(self):
        outside = write(self.root, "other/session.jsonl", b"fixture")
        self.index(PI, "pi")
        for home in (self.mac, self.guest):
            path = home / PI
            path.parent.mkdir(parents=True)
            for alias in ("leaf", "hardlink", "parent"):
                with self.subTest(home=home.name, alias=alias):
                    if alias == "leaf":
                        path.symlink_to(outside)
                    elif alias == "hardlink":
                        os.link(outside, path)
                    else:
                        path.parent.rmdir()
                        path.parent.symlink_to(outside.parent)
                    with self.assertRaises((ValueError, OSError)):
                        if home == self.mac:
                            history.export(home, BytesIO())
                        else:
                            history.receive(home, BytesIO(archive(PI)))
                    (path.parent if alias == "parent" else path).unlink()
        self.assertEqual(outside.read_bytes(), b"fixture")

    def test_incomplete_corrupt_and_conflicting_input(self):
        data = archive(PI)
        for damaged in (data[:data.index(b"fixture") + 2], data.replace(b"fixture", b"changed")):
            with self.assertRaises((ValueError, tarfile.TarError)):
                history.receive(self.guest, BytesIO(damaged))
            self.assertEqual(files(self.guest), {})
        with self.assertRaises(ValueError):
            history.receive(self.guest, BytesIO(archive(PI, count=2)))
        live = write(self.guest, PI, b"live")
        for verify in (False, True):
            with self.assertRaises(ValueError):
                history.receive(self.guest, BytesIO(data), verify)
            self.assertEqual(live.read_bytes(), b"live")

    def test_staging_without_a_local_index(self):
        source = self.root / "appliance"
        source.mkdir()
        history.stage(source, self.guest)
        self.assertEqual(files(self.guest), {})
        wanted = [PI, BB, PROFILE + LOG, PROFILE.replace("userdata", "dev") + LOG]
        for name in [*wanted, ".t3/userdata/secrets", ".pi/agent/auth.json", ".bb/settings.json",
                     ".bb/pi-bridge-sessions/nested/no.jsonl", PROFILE + "/credentials.json",
                     PROFILE + "/brain/abc/.system_generated/logs/debug.jsonl"]:
            write(source, name)
        other = SUMMARY.replace("userdata", "dev")
        for name in (SUMMARY, other):
            with closing(sqlite3.connect(source / name)) as db:
                db.execute("CREATE TABLE fixture(id)")
        history.stage(source, self.guest)
        self.assertEqual(set(files(self.guest)), set(wanted))
        history.stage(source, self.guest, SUMMARY + "\n")
        self.assertEqual(set(files(self.guest)), {*wanted, SUMMARY})
        write(source, other + "-wal")
        for name in (PI, ".t3/userdata/statev2.sqlite", SUMMARY.replace(".t3/", ".t3-fork/"), other):
            with self.subTest(name=name), self.assertRaises(ValueError):
                history.stage(source, self.guest, name)
        self.assertEqual(set(files(self.guest)), {*wanted, SUMMARY})
        live = write(self.guest, PI, b"preserve")
        with self.assertRaises(ValueError):
            history.stage(source, self.guest)
        self.assertEqual(live.read_bytes(), b"preserve")


if __name__ == "__main__":
    unittest.main()
