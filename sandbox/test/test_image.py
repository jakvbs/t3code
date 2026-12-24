"""Image staging against local Git repositories and synthetic homes."""
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
from projects import stage_projects


def git(repo, *args):
    return sp.check_output(["/usr/bin/git", "-C", repo, *args]).strip()


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


class Image(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.home = root / "station"
        self.dest = root / "stage"
        self.dest.mkdir()
        write(self.home / ".legible/settings", "private")
        env = patch.dict(os.environ, HOME=str(self.home), GIT_CONFIG_GLOBAL=os.devnull,
                         GIT_CONFIG_NOSYSTEM="1")
        env.start()
        self.addCleanup(env.stop)
        self.names = ("dotfiles", "legible", "t3code")
        for name in self.names:
            repo = self.home / ".repos" / name
            write(repo / ".gitignore", ".env*\n!.env.example\nnode_modules/\nlocal/\n")
            write(repo / ".env.example", "sample")
            git(repo, "init", "-qb", "main")
            git(repo, "remote", "add", "origin", f"https://github.com/example/{name}.git")
            git(repo, "config", "user.name", "Fixture")
            git(repo, "config", "user.email", "fixture@example.org")
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "base")
            git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        self.repo = self.home / ".repos/t3code"

    def test_committed_files_history_and_dependencies_only(self):
        git(self.repo, "remote", "set-url", "origin", "git@github.com:example/t3code.git")
        git(self.home / ".repos/dotfiles", "remote", "set-url", "origin", "ssh://git@github.com/example/dotfiles.git")
        write(self.repo / "package.json", "{}")
        write(self.repo / "app/main", "committed")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "local commit")
        with self.assertRaisesRegex(ValueError, "Install dependencies.*t3code"):
            stage_projects(self.home, self.dest)
        for path in (".env", "app/.env.local", "local/secret", "node_modules/.env", ".git/hooks/private"):
            write(self.repo / path, "private")
        write(self.repo / "node_modules/lib/index.js", "installed")
        folder = self.repo / "app/node_modules"
        folder.mkdir(parents=True)
        (folder / "lib").symlink_to("../../node_modules/lib")
        (self.home / ".repos/extra").mkdir()
        stage_projects(self.home, self.dest)

        repos = self.dest / ".repos"
        self.assertCountEqual([repo.name for repo in repos.iterdir()], self.names)
        for repo in repos.iterdir():
            self.assertEqual(git(repo, "status", "--porcelain"), b"")
            source = self.home / ".repos" / repo.name
            self.assertEqual(git(repo, "config", "--local", "--get-all", "remote.origin.url"),
                             f"https://github.com/example/{repo.name}.git".encode())
            self.assertEqual(git(repo, "rev-parse", "--abbrev-ref", "@{upstream}"), b"origin/main")
            self.assertEqual(git(repo, "rev-parse", "HEAD", "@{upstream}"),
                             git(source, "rev-parse", "HEAD", "origin/main"))
            self.assertEqual((repo / ".env.example").read_text(), "sample")
        copy = repos / "t3code"
        self.assertEqual(git(copy, "diff", "--name-only", "origin/main", "HEAD"), b"app/main\npackage.json")
        self.assertEqual((copy / "app/node_modules/lib/index.js").read_text(), "installed")
        for path in (".env", "app/.env.local", "local", "node_modules/.env", ".git/hooks/private"):
            self.assertFalse((copy / path).exists(), path)
        self.assertEqual((self.dest / ".legible/settings").read_text(), "private")

    def test_rejects_credentials_without_echoing_them(self):
        git(self.repo, "remote", "set-url", "origin", "https://user:fixture@github.com/example/t3code.git")
        with self.assertRaisesRegex(ValueError, "origin") as error:
            stage_projects(self.home, self.dest)
        self.assertNotIn("fixture", str(error.exception))
        self.assertFalse((self.dest / ".repos").exists())

    def test_dirty_source_blocks_replacement_and_preserves_work(self):
        write(self.dest / ".legible/settings", "previous")
        for state, path in (("untracked", "new"), ("unstaged", ".env.example"), ("staged", ".env.example")):
            with self.subTest(state=state):
                write(self.repo / path, "work")
                if state == "staged":
                    git(self.repo, "add", path)
                index = (self.repo / ".git/index").read_bytes()
                with self.assertRaisesRegex(ValueError, "Dirty checkout.*t3code"):
                    stage_projects(self.home, self.dest)
                self.assertEqual((self.repo / path).read_text(), "work")
                self.assertEqual((self.repo / ".git/index").read_bytes(), index)
                self.assertEqual((self.dest / ".legible/settings").read_text(), "previous")
                if state == "untracked":
                    (self.repo / path).unlink()

    def test_refresh_replaces_the_link_without_writing_through_it(self):
        dotfiles = self.home / ".repos/dotfiles"
        (self.dest / ".legible").symlink_to(dotfiles)
        write(self.dest / ".repos/t3code/.env", "stale")
        stage_projects(self.home, self.dest)
        self.assertFalse((self.dest / ".legible").is_symlink())
        self.assertFalse((dotfiles / "settings").exists())
        self.assertFalse((self.dest / ".repos/t3code/.env").exists())
        write(self.home / ".legible/settings", "updated")
        stage_projects(self.home, self.dest)
        self.assertEqual((self.dest / ".legible/settings").read_text(), "updated")
