"""Private imports use the Linux catalog even when the Mac bridge is absent."""
import asyncio
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import catalog


class LinuxCatalog(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repos = self.root / "station" / ".repos"
        self.project = self.repos / "sample"
        self.archive = self.root / "archive"
        self.session = self.root / "session"
        (self.session / ".repos").mkdir(parents=True)
        self.archive.mkdir()
        (self.project / ".git").mkdir(parents=True)
        (self.project / ".git/HEAD").write_text("ref: refs/heads/main\n")
        changes = patch.multiple(catalog, REPOS=self.repos, IMPORTS=self.archive)
        changes.start()
        self.addCleanup(changes.stop)

    def test_only_direct_ordinary_checkouts(self):
        (self.repos / "pointer").symlink_to(self.project)
        (self.repos / "worktree").mkdir()
        (self.repos / "worktree/.git").write_text("gitdir: ../sample/.git")
        (self.repos / "redirect").mkdir()
        (self.repos / "redirect/.git").symlink_to(self.project / ".git")
        (self.repos / "other/.git").mkdir(parents=True)
        (self.repos / "other/.git/HEAD").symlink_to(self.project / ".git/HEAD")
        (self.repos / "empty").mkdir()
        self.assertEqual(catalog.repositories(), ["sample"])
        for name in (".", "..", "sample/.git", "/sample", "-x", None):
            with self.assertRaises(ValueError):
                asyncio.run(catalog.bring(self.session, name))

    def test_filtered_private_copy(self):
        included = (".git/refs/heads/main", "new/dirty.ts")
        excluded = (".env", "new/.env.local", "new/example.key", ".ssh/id_ed25519",
                    "node_modules/private.js", ".git/hooks/pre-commit", ".git/logs/HEAD")
        for name in included + excluded:
            path = self.project / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
        (self.project / ".git/config").write_text(
            '[remote "origin"]\n url = git@github.com:org/demo.git\n[core]\n hooksPath = /other\n')
        (self.project / "safe").symlink_to("new/dirty.ts")
        (self.project / "outside").symlink_to("../../station")
        destination = self.archive / "snapshot"
        catalog.snapshot("sample", destination)
        for name in included:
            self.assertEqual((destination / name).read_text(), name)
        for name in excluded + ("outside",):
            self.assertFalse((destination / name).exists() or (destination / name).is_symlink())
        self.assertTrue((destination / "safe").is_symlink())
        config = (destination / ".git/config").read_text()
        self.assertIn("https://github.com/org/demo.git", config)
        self.assertNotIn("hooksPath", config)
        (destination / "new/dirty.ts").write_text("private")
        self.assertEqual((self.project / "new/dirty.ts").read_text(), "new/dirty.ts")
        with self.assertRaises(ValueError):
            catalog.snapshot("missing", self.archive / "invalid")

    def test_reopening_preserves_edits(self):
        local = self.session / ".repos/sample"
        local.mkdir()
        (local / "dirty").write_text("mine")
        result = asyncio.run(catalog.bring(self.session, "sample"))
        self.assertFalse(result["created"])
        self.assertEqual((local / "dirty").read_text(), "mine")
