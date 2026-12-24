"""Publish real Git bundles from a synthetic private home."""
from contextlib import chdir, redirect_stdout
from importlib.machinery import SourceFileLoader
from io import StringIO
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
from types import ModuleType
import unittest
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[1] / "workspaces/t3-env"


def git(folder, *args):
    return sp.check_output(["/usr/bin/git", "-C", folder, *args], text=True).strip()


class Publication(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        self.repos = home / ".repos"
        self.repos.mkdir()
        self.enterContext(patch.dict(os.environ, HOME=str(home), GIT_CONFIG_GLOBAL=os.devnull,
                                     GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file"))
        self.cli = ModuleType("t3_env")
        SourceFileLoader("t3_env", str(CLI)).exec_module(self.cli)
        self.cli.DATA = home / "data"
        self.cli.DATA.mkdir()
        self.cli.RUN = home / "session"
        self.cli.RUN.mkdir()
        (self.cli.RUN / "context.json").write_text(json.dumps({"taskRevision": "current"}))

    def checkout(self, name):
        repo = self.repos / name
        repo.mkdir(parents=True)
        git(repo, "init", "-qb", "main")
        git(repo, "config", "user.name", "Fixture")
        git(repo, "config", "user.email", "fixture@example.org")
        git(repo, "commit", "--allow-empty", "-qm", name)
        return repo, git(repo, "rev-parse", "HEAD")

    def publish(self, repo, base):
        def receive(**request):
            bundle = self.cli.DATA / (request["file"] + ".bundle")
            self.assertEqual(request["baseCommit"], base)
            self.assertEqual(request["commit"], git(repo, "rev-parse", "HEAD"))
            self.assertEqual(git(repo, "bundle", "list-heads", bundle), request["commit"] + " HEAD")
            return {"token": "received"}

        with chdir(repo), patch.object(self.cli, "request", receive), redirect_stdout(StringIO()):
            self.cli.publish(None)

    def test_start_in_repos_and_resume_after_commits(self):
        first, second = self.checkout("one"), self.checkout("two")
        (first[0] / "draft").write_text("inherited")
        nested, _ = self.checkout("other/nested")
        (self.repos / "link").symlink_to(nested)
        (self.repos / "other/.git").symlink_to(nested / ".git")
        git(self.repos, "init", "-q", "unborn")
        with chdir(self.repos):
            self.cli.remember()
            for repo, _ in (first, second):
                git(repo, "commit", "--allow-empty", "-qm", "worker")
            self.cli.remember()
        self.assertEqual(len(list(self.cli.DATA.glob("base-*"))), 2)
        for repo, base in (first, second):
            self.publish(repo, base)
        self.assertEqual((first[0] / "draft").read_text(), "inherited")

    def test_open_then_reopen_preserves_import_base(self):
        repo, base = self.checkout("extra")
        # No PostgreSQL templates are needed for the CLI parser.
        self.enterContext(patch.object(Path, "iterdir", return_value=()))
        self.enterContext(patch.object(sys, "argv", ["t3-env", "open", "extra"]))
        replies = [{"name": "extra", "created": True, "commit": base}, {"name": "extra", "created": False}]
        with chdir(self.repos), patch.object(self.cli, "request", side_effect=replies), redirect_stdout(StringIO()):
            self.cli.main()
            git(repo, "commit", "--allow-empty", "-qm", "worker")
            self.cli.main()
        self.publish(repo, base)
