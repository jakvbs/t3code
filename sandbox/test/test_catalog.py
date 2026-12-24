"""Private imports use the Linux catalog even when the Mac bridge is absent."""
import asyncio
import os
import shutil
import subprocess as sp
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import catalog
import store

CLI = Path(catalog.__file__).with_name("t3-env")
URL = "https://github.com/org/demo.git"


def git(folder, *args):
    return sp.check_output(["/usr/bin/git", "-c", "user.name=Test", "-c", "user.email=test@example.org",
                            *args], cwd=folder, text=True).strip()


def commit(folder, text):
    (folder / "code").write_text(text)
    git(folder, "add", ".")
    git(folder, "commit", "-qm", text)
    return git(folder, "rev-parse", "HEAD")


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
        env = patch.dict(os.environ, HOME=str(self.root), GIT_CONFIG_GLOBAL="/dev/null",
                         GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file")
        env.start()
        self.addCleanup(env.stop)
        self.project.mkdir(parents=True)
        git(self.project, "init", "-qb", "main")
        self.base = commit(self.project, "base")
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
        excluded = (".env", "new/.env.local", "new/example.key", ".ssh/id_ed25519",
                    "node_modules/private.js")
        for name in excluded:
            path = self.project / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(name)
        (self.project / "safe").symlink_to("code")
        (self.project / "outside").symlink_to("../../station")
        tip = commit(self.project, "committed")
        (self.project / "code").write_text("staged")
        git(self.project, "add", "code")
        (self.project / "code").write_text("dirty")
        (self.project / "untracked").touch()
        (self.project / ".git/hooks/pre-commit").touch()
        git(self.project, "remote", "add", "origin", "git@github.com:org/demo.git")
        git(self.project, "config", "core.hooksPath", "/other")
        info = catalog.inspect("sample")
        self.assertEqual(info["status"], "no-upstream")
        destination = self.archive / "snapshot"
        catalog.snapshot("sample", destination, info)
        for name in excluded + ("outside", "untracked", ".git/hooks/pre-commit", ".git/objects/info/alternates"):
            self.assertFalse(os.path.lexists(destination / name), name)
        self.assertEqual((destination / "safe").read_text(), "committed")
        self.assertEqual(git(destination, "rev-parse", "HEAD"), tip)
        self.assertEqual(git(destination, "status", "--porcelain"), "")
        self.assertEqual(git(destination, "remote", "get-url", "origin"), URL)
        # Diff uses the first local HEAD movement to identify imports made during the turn.
        self.assertFalse((destination / ".git/logs/HEAD").exists())
        commit(destination, "private change")
        self.assertEqual((destination / ".git/logs/HEAD").read_text().split()[0], tip)
        self.assertNotIn("hooksPath", (destination / ".git/config").read_text())
        self.assertEqual((self.project / "code").read_text(), "dirty")
        git(self.project, "remote", "set-url", "origin", "https://user:example@github.com/org/demo.git")
        self.assertIsNone(catalog.inspect("sample")["url"])
        with self.assertRaises(ValueError):
            catalog.inspect("missing")

    def upstream(self):
        bare = self.root / "remote"
        git(self.root, "init", "-q", "--bare", "-b", "main", bare)
        git(self.project, "push", "-q", bare, "main")
        git(self.project, "remote", "add", "origin", URL)
        git(self.project, "config", "branch.main.remote", "origin")
        git(self.project, "config", "branch.main.merge", "refs/heads/main")
        original = catalog.git

        def local(repo, *args, network=False, **kwargs):
            if network and "fetch" in args:
                args = tuple(str(bare) if arg == URL else arg for arg in args)
                network = False
            return original(repo, *args, network=network, **kwargs)

        transport = patch.object(catalog, "git", local)
        transport.start()
        self.addCleanup(transport.stop)
        return bare

    def test_two_coordinators_and_worker(self):
        bare = self.upstream()
        first, second = self.root / "first", self.root / "second"
        for folder in (first, second):
            info = catalog.inspect("sample")
            self.assertEqual(info["status"], "verified")
            catalog.snapshot("sample", folder, info)
            git(folder, "remote", "set-url", "origin", bare)
        (first / "draft").write_text("private")
        worker = self.root / "worker"
        worker.mkdir()
        def copy(*args, **kwargs):
            sp.run(["--reflink=auto" if arg == "--reflink=always" else arg for arg in args],
                   check=True, **kwargs)
        with patch.object(store, "run", copy), patch.object(store, "SCOPES", self.root / "scopes"):
            store.clone("a" * 32, first, worker)
        self.assertEqual((worker / "draft").read_text(), "private")
        self.assertFalse((second / "draft").exists())
        (worker / "draft").write_text("worker")
        self.assertEqual((first / "draft").read_text(), "private")
        (first / "draft").unlink()
        new = commit(first, "one")
        other = commit(second, "two")
        (second / "draft").write_text("mine")
        command = [sys.executable, "-I", "-B", "-c", "import runpy,sys; runpy.run_path(sys.argv[1])['check_push']()", CLI]
        check = sp.run(command, cwd=first, capture_output=True, text=True, check=True)
        self.assertIn("git push origin", check.stdout)
        self.assertEqual(git(bare, "rev-parse", "main"), self.base)
        git(first, "push", "-q", "origin", "main")
        conflict = sp.run(command, cwd=second, capture_output=True, text=True)
        self.assertNotEqual(conflict.returncode, 0)
        self.assertIn("Remote changes", conflict.stderr)
        self.assertEqual(git(second, "rev-parse", "HEAD"), other)
        self.assertEqual((second / "draft").read_text(), "mine")
        (self.project / "code").write_text("Linux WIP")
        info = catalog.inspect("sample")
        self.assertEqual(info["commit"], new)
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), self.base)
        self.assertEqual((self.project / "code").read_text(), "Linux WIP")
        bare.rename(self.root / "offline")
        cached = catalog.inspect("sample")
        self.assertEqual(cached["status"], "offline-or-unavailable")
        self.assertEqual(cached["commit"], new)
        self.assertNotEqual(sp.run(command, cwd=first, capture_output=True).returncode, 0)

    def test_updated_image_tracks_origin_for_every_project_and_preserves_dependencies(self):
        bare = self.upstream()
        image = self.root / "image"
        catalog.snapshot("sample", image, catalog.inspect("sample"))
        (image / ".git/info").mkdir(exist_ok=True)
        (image / ".git/info/exclude").write_text("node_modules/\n")
        (image / "node_modules").mkdir()
        (image / "node_modules/tool").touch()
        fresh = shutil.copytree(image, self.root / "fresh")
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare, writer)
        new = commit(writer, "remote")
        git(writer, "push", "-q", "origin", "main")
        local = commit(self.project, "local")
        info = catalog.inspect("sample")
        self.assertEqual((info["ahead"], info["behind"]), (1, 1))
        self.assertEqual(info["commit"], new)
        catalog.snapshot("sample", fresh, info, seeded=True)
        self.assertEqual((fresh / "code").read_text(), "remote")
        self.assertTrue((fresh / "node_modules/tool").exists())
        self.assertEqual(git(fresh, "status", "--porcelain"), "")
        self.assertEqual(git(image, "rev-parse", "HEAD"), self.base)
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        for name in ("t3code", "dotfiles"):
            shutil.copytree(self.project, self.repos / name)
            self.assertEqual(catalog.inspect(name)["commit"], new)
            self.assertEqual(git(self.repos / name, "rev-parse", "HEAD"), local)

    def test_record_base_outside_git_is_quiet(self):
        result = sp.run([sys.executable, "-I", "-B", CLI, "record-base"], cwd=self.repos, capture_output=True)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_reopening_preserves_edits(self):
        local = self.session / ".repos/sample"
        local.mkdir()
        (local / "dirty").write_text("mine")
        result = asyncio.run(catalog.bring(self.session, "sample"))
        self.assertFalse(result["created"])
        self.assertEqual((local / "dirty").read_text(), "mine")
