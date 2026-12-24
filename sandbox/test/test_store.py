"""Offline workspace checks with private homes, an actual SQLite store and GNU cp."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import store


def write(home, name):
    path = home / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(name)
    return path


class Workspaces(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for name in ("work", "output", "run", "images/initial/home"):
            (self.root / name).mkdir(parents=True)
        (self.root / "current").write_text("initial")
        self.history = self.root / "history/initial/home"
        self.mounts = []
        run = store.run

        def command(program, *args, **kwargs):
            if program == "mount":
                self.mounts.append(args[args.index("-o") + 1].split(",")[0])
                return
            # tmpfs and some CI filesystems cannot reflink.
            args = ["--reflink=auto" if arg == "--reflink=always" else arg for arg in args]
            return run(program, *args, **kwargs)

        patches = (patch.multiple(store, ROOT=self.root, RUN=self.root / "run",
                                  SCOPES=self.root / "scopes", run=command),
                   patch.object(store.os, "chown"))
        for setting in patches:
            setting.start()
            self.addCleanup(setting.stop)
        self.store = store.Store()
        self.addCleanup(lambda: self.store.db.close())

    def restart(self):
        self.store.db.close()
        self.store = store.Store()

    def test_child_gets_only_the_non_private_delta(self):
        parent = self.store.prepare("a" * 32)
        source = self.root / "work" / parent["id"] / "upper"
        private = [".codex/session", ".gemini/log", ".pi/agent/sessions/run.jsonl",
                   ".bb/pi-bridge-sessions/run.jsonl", ".t3/dev/providers/log",
                   ".t3/userdata/providers/log", ".t3-fork/userdata/account",
                   ".local/share/legible/session-search/index.db",
                   ".local/share/legible/session-search/index.db-wal"]
        keep = [".repos/project/dirty", ".bb/settings", ".t3/dev/file", ".t3/userdata/file",
                ".t3-fork/worktrees/change", ".local/share/legible/other/file", ".local/bin/tool"]
        for name in private + keep:
            write(source, name)
        (source / "link").symlink_to(".repos/project/dirty")
        child = self.store.prepare("b" * 32, parent["owner"])
        base = self.root / "work" / child["id"]
        target = base / "upper"
        self.assertEqual({str(p.relative_to(target)): p.read_text() for p in target.rglob("*")
                          if not p.is_symlink() and p.is_file()}, {name: name for name in keep})
        self.assertEqual((target / "link").readlink(), Path(".repos/project/dirty"))
        self.assertFalse((base / "discarded-provider-state").exists())
        for name in private:
            self.assertEqual((source / name).read_text(), name)

    def test_links_on_private_branches_never_redirect_the_copy(self):
        source, target = self.root / "source", self.root / "target"
        target.mkdir()
        links = [".local/share", ".bb", ".t3/dev", ".t3/userdata/providers", ".t3-fork/userdata"]
        for name in links:
            outside = self.root / "outside" / name
            write(outside, "providers/log")
            write(outside, "other")
            link = source / name
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(outside)
        write(source, ".t3/userdata/keep")
        store.clone("a" * 32, source, target)
        for name in links:
            outside = self.root / "outside" / name
            self.assertFalse(os.path.lexists(target / name), name)
            self.assertEqual((source / name).readlink(), outside)
            self.assertEqual((outside / "providers/log").read_text(), "providers/log")
        self.assertEqual((target / ".t3/userdata/keep").read_text(), ".t3/userdata/keep")

    def test_new_volumes_keep_their_layer_across_restart_and_transfer(self):
        parent, child, successor = "a" * 32, "b" * 32, "c" * 32
        initial = self.root / "images/initial/home"
        self.store.prepare(parent)
        self.history.mkdir(parents=True)
        (self.root / "current").write_text("new")
        self.restart()
        self.store.prepare(parent)
        first = self.store.prepare(child, parent)
        self.restart()
        self.store.prepare(child)
        moved = self.store.prepare(successor, parent, predecessor=child)
        self.assertEqual(moved["id"], first["id"])
        self.store.prepare("d" * 32)
        plain = f"lowerdir={initial}"
        extra = f"lowerdir={self.history}:{initial}"
        self.assertEqual(self.mounts, [plain, plain, extra, extra, extra,
                                       f"lowerdir={self.root}/images/new/home"])

    def test_missing_or_replaced_history_never_changes_a_volume(self):
        self.history.mkdir(parents=True)
        owner = "a" * 32
        self.store.prepare(owner)
        self.restart()
        self.history.rename(self.history.with_name("old"))
        with patch.object(os.path, "ismount", return_value=True):
            self.store.prepare(owner)
        with self.assertRaises(ValueError):
            self.store.prepare(owner)
        self.history.mkdir()
        with self.assertRaises(ValueError):
            self.store.prepare(owner)
        self.assertEqual(len(self.mounts), 1)

    def test_unsafe_layer_paths_are_rejected_before_registration(self):
        self.history.mkdir(parents=True)
        owner = "a" * 32
        for path in (self.root / "history", self.history.parent, self.history):
            original = path.rename(path.with_name("original"))
            path.symlink_to(original)
            with self.subTest(path=path), self.assertRaises(PermissionError):
                self.store.prepare(owner)
            self.assertIsNone(self.store.get(owner))
            path.unlink()
            original.rename(path)
        with patch.object(os, "geteuid", return_value=os.geteuid() + 1), self.assertRaises(PermissionError):
            self.store.prepare(owner)
        self.history.parent.chmod(0o777)
        with self.assertRaises(PermissionError):
            self.store.prepare(owner)
        self.assertIsNone(self.store.get(owner))
        self.assertEqual(self.mounts, [])

    def test_invalid_stored_image_cannot_select_a_lower_directory(self):
        owner = "a" * 32
        self.store.prepare(owner)
        for name in ("../other", "other:lower", "other,upperdir=x"):
            self.store.db.execute("UPDATE workspaces SET image=?", (name,))
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.store.prepare(owner)
            with self.subTest(name=name, child=True), self.assertRaises(ValueError):
                self.store.prepare("b" * 32, owner)
        self.assertEqual(len(self.mounts), 1)


if __name__ == "__main__":
    unittest.main()
