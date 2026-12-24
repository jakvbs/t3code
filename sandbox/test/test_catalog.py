"""Private imports use the Linux catalog even when the Mac bridge is absent."""
import asyncio
from contextlib import chdir, redirect_stderr, redirect_stdout
from io import StringIO
import json
import runpy
import os
import shutil
import signal
import subprocess as sp
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import catalog
import store
import t3_upstream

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
        self.enterContext(patch.object(os, "getuid", return_value=1000))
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
        git(self.project, "push", "-q", bare.as_uri(), "main")
        git(self.project, "remote", "add", "origin", URL)
        git(self.project, "config", "branch.main.remote", "origin")
        git(self.project, "config", "branch.main.merge", "refs/heads/main")
        original = t3_upstream.git

        def local(repo, *args, network=False, **kwargs):
            if network and ("fetch" in args or "--exit-code" in args):
                self.assertIn(URL, args)
                args = tuple(bare.as_uri() if arg == URL else arg for arg in args)
            return original(repo, *args, network=False, **kwargs)

        self.enterContext(patch.object(t3_upstream, "git", local))
        return bare

    def check_push(self, repo, failure=None):
        out, err = StringIO(), StringIO()
        with chdir(repo), redirect_stdout(out), redirect_stderr(err), patch.object(sys, "path", sys.path.copy()):
            check = runpy.run_path(str(CLI))["check_push"]
            if failure:
                with self.assertRaisesRegex(SystemExit, failure):
                    check()
                self.assertEqual(out.getvalue(), "")
            else:
                check()
                self.assertEqual(out.getvalue(), "git push origin refs/heads/main:refs/heads/main\n")
        return err.getvalue()

    def test_isolated_cli_loads_only_installed_sibling(self):
        installed = self.root / "usr/local/bin"
        installed.mkdir(parents=True)
        for script in (CLI, CLI.with_name("t3_upstream.py")):
            shutil.copy(script, installed)
        (self.project / "t3_upstream.py").write_text("raise AssertionError()")
        git(self.project, "remote", "add", "origin", "https://user:example@github.com/org/demo")
        probe = ("import os,runpy,sys; os.getuid=lambda:1000; "
                 "runpy.run_path(sys.argv[1])['check_push']()")
        result = sp.run([sys.executable, "-I", "-B", "-c", probe, installed / "t3-env"],
                        cwd=self.project, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr.strip(), "Expected a GitHub origin without credentials")
        self.assertEqual(result.stdout, "")

    def test_rewritten_branch_seeds_new_sessions_without_touching_local_work(self):
        bare = self.upstream()
        previous = catalog.inspect("sample")
        image = self.root / "image"
        catalog.snapshot("sample", image, previous)
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        git(writer, "checkout", "-q", "--orphan", "new")
        new = commit(writer, "replacement")
        git(writer, "tag", "other")
        git(writer, "push", "-q", "--force", "origin", "new:main", "other")
        local = commit(self.project, "local")
        (self.project / "code").write_text("dirty")
        git(self.project, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*")
        git(self.project, "config", "fetch.prune", "true")
        git(self.project, "config", "fetch.pruneTags", "true")
        git(self.project, "tag", "keep")
        info = catalog.inspect("sample")
        self.assertEqual((info["status"], info["commit"]), ("rewritten", new))
        self.assertEqual(git(self.project, "rev-parse", "origin/main"), new)
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        self.assertEqual((self.project / "code").read_text(), "dirty")
        self.assertEqual(git(self.project, "tag"), "keep")
        self.assertFalse((self.project / ".git/FETCH_HEAD").exists())
        warning = self.check_push(image, "Remote changes")
        for marker in ("rewritten", self.base, new, "merge"):
            self.assertIn(marker, warning)
        self.assertEqual(git(image, "rev-parse", "origin/main"), new)
        fresh = shutil.copytree(image, self.root / "fresh")
        catalog.snapshot("sample", fresh, info, seeded=True)
        self.assertEqual(git(fresh, "rev-parse", "HEAD"), new)
        self.assertEqual(git(image, "rev-parse", "HEAD"), self.base)
        self.assertEqual(catalog.inspect("sample")["status"], "verified")

    def test_transport_loss_after_advertisement_uses_only_the_cached_commit(self):
        bare = self.upstream()
        cached = catalog.inspect("sample")["commit"]
        local = commit(self.project, "local")
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        new = commit(writer, "remote")
        git(bare, "fetch", "-q", writer.as_uri(), "main:main")
        transport = t3_upstream.git

        def timeout(repo, *args, **kwargs):
            if "fetch" in args:
                self.assertEqual(args[-1], new)
                raise sp.TimeoutExpired("fetch", 8)
            return transport(repo, *args, **kwargs)

        with patch.object(t3_upstream, "git", timeout):
            info = catalog.inspect("sample")
            self.assertEqual((info["status"], info["commit"]), ("offline-cache", cached))
            self.assertEqual(git(self.project, "rev-parse", "origin/main"), cached)
            self.check_push(self.project, "offline-cache")
            git(self.project, "update-ref", "-d", "refs/remotes/origin/main")
            info = catalog.inspect("sample")
            self.assertEqual(info["status"], "unavailable")
            self.assertNotIn("commit", info)

        # Local refusal after a successful download must not be reported as a transport loss.
        git(self.project, "update-ref", "refs/remotes/origin/main", cached)
        git(self.project, "config", "core.filesRefLockTimeout", "0")
        (self.project / ".git/refs/remotes/origin/main.lock").touch()
        info = catalog.inspect("sample")
        self.assertEqual((info["status"], info["commit"]), ("verified", new))
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        self.assertEqual(git(self.project, "rev-parse", "origin/main"), cached)

    def test_retry_after_a_partial_fetch_checks_the_tree_before_updating_origin(self):
        bare = self.upstream()
        cached = catalog.inspect("sample")["commit"]
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        tip = commit(writer, "published")
        git(writer, "push", "-q", "origin", "main")
        run = t3_upstream.git

        def partial(repo, *args, **kwargs):
            if "fetch" in args:
                # Git can unpack loose commits and trees before receiving their blobs.
                for oid in (tip, git(writer, "rev-parse", tip + "^{tree}")):
                    obj = Path(".git/objects") / oid[:2] / oid[2:]
                    (repo / obj).parent.mkdir(exist_ok=True)
                    shutil.copyfile(writer / obj, repo / obj)
                raise sp.TimeoutExpired("git", 16)
            return run(repo, *args, **kwargs)

        with patch.object(t3_upstream, "git", partial):
            self.assertEqual(catalog.inspect("sample")["commit"], cached)
        self.assertEqual(git(self.project, "rev-parse", "origin/main"), cached)
        self.assertEqual(git(self.project, "cat-file", "-t", tip), "commit")
        self.assertIsNone(run(self.project, "rev-list", "--objects", "--quiet", tip, optional=True))
        info = catalog.inspect("sample")
        self.assertEqual((info["status"], info["commit"]), ("verified", tip))
        self.assertEqual(git(self.project, "rev-list", "--objects", "--quiet", "origin/main"), "")
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), self.base)
        destination = self.archive / "snapshot"
        catalog.snapshot("sample", destination, info)
        self.assertEqual((destination / "code").read_text(), "published")

    def test_concurrent_fetch_cannot_select_an_unpublished_head(self):
        bare = self.upstream()
        catalog.inspect("sample")
        local = commit(self.project, "private")
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        new = commit(writer, "published")
        git(writer, "push", "-q", "origin", "main")
        tracking = "refs/remotes/origin/main"
        run = t3_upstream.git
        other = commit(self.project, "unrelated")
        git(self.project, "reset", "--soft", local)

        for concurrent in (new, other):
            git(self.project, "update-ref", tracking, self.base)

            def race(repo, *args, **kwargs):
                if "update-ref" in args:
                    git(repo, "update-ref", tracking, concurrent)
                return run(repo, *args, **kwargs)

            with self.subTest(concurrent=concurrent), patch.object(t3_upstream, "git", race):
                info = catalog.inspect("sample")
                self.assertEqual((info["status"], info.get("commit")), ("verified", new))
                self.assertEqual(git(self.project, "rev-parse", tracking), concurrent)
                self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)

        git(self.project, "update-ref", tracking, new)
        git(self.project, "config", "url.https://example.org/.insteadOf", "https://github.com/")
        info = catalog.inspect("sample")
        self.assertEqual(info.get("commit"), new)
        self.assertNotIn(info["status"], t3_upstream.FRESH)
        self.check_push(self.project, "destinations differ")

    def test_shared_network_budget_and_longer_explicit_push_check(self):
        bare = self.upstream()
        writer = self.root / "writer"
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        run = t3_upstream.git
        elapsed = 0

        def delayed(repo, *args, **kwargs):
            nonlocal elapsed
            if "--exit-code" in args or "fetch" in args:
                delay = 4 if "--exit-code" in args else duration
                elapsed += delay
                if kwargs.get("deadline", 0) < elapsed:
                    raise sp.TimeoutExpired("git", delay)
            return run(repo, *args, **kwargs)

        for duration in (4, 45):
            new = commit(writer, f"remote {duration}")
            git(writer, "push", "-q", "origin", "main")
            with patch.object(t3_upstream, "git", delayed), patch.object(
                    t3_upstream, "monotonic", lambda: elapsed):
                if duration == 4:
                    self.assertEqual(catalog.inspect("sample")["commit"], new)
                else:
                    self.assertEqual(catalog.inspect("sample")["status"], "offline-cache")
                    self.assertIn(new, self.check_push(self.project, "Remote changes"))

    def test_missing_branch_is_not_an_offline_cache_hit(self):
        bare = self.upstream()
        catalog.inspect("sample")
        local = commit(self.project, "local")
        git(bare, "update-ref", "-d", "refs/heads/main")
        info = catalog.inspect("sample")
        self.assertEqual((info["status"], info["commit"]), ("missing-branch", self.base))
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        self.check_push(self.project, "Branch missing")
        self.assertEqual(git(self.project, "rev-parse", "origin/main"), self.base)

    def test_background_result_predating_rewind_cannot_seed_a_new_session(self):
        bare = self.upstream()
        advanced = commit(self.project, "advanced")
        git(self.project, "push", "-q", bare.as_uri(), "main")

        async def exercise():
            started, release = asyncio.Event(), asyncio.Event()

            async def receive():
                info = catalog.inspect("sample")
                started.set()
                await release.wait()
                return json.dumps(info).encode(), None

            with patch.dict(catalog.latest, clear=True), patch.object(
                    asyncio, "create_subprocess_exec") as spawn, patch.object(catalog.time, "time") as now:
                now.return_value = 100
                proc = spawn.return_value
                proc.returncode = 0
                proc.communicate.side_effect = receive
                background = asyncio.create_task(catalog.refresh("sample", background=True))
                await started.wait()
                git(bare, "update-ref", "refs/heads/main", self.base, advanced)
                asyncio.get_running_loop().call_soon(release.set)
                fresh = await catalog.refresh("sample")
                self.assertEqual((await background)["commit"], advanced)
                self.assertEqual((fresh["status"], fresh["commit"]), ("rewritten", self.base))
                self.assertEqual(fresh["verifiedAt"], 100)
                self.assertIn("verified", self.check_push(self.project))
                bare.rename(self.root / "offline")
                now.return_value = 101
                cached = await catalog.refresh("sample")
                self.assertEqual((cached["status"], cached["commit"]), ("offline-cache", self.base))
                self.assertEqual((cached["checked"], cached["verifiedAt"]), (101, 100))
                git(self.project, "update-ref", "-d", "refs/remotes/origin/main")
                unavailable = await catalog.refresh("sample")
                self.assertEqual(unavailable["status"], "unavailable")
                self.assertNotIn("commit", unavailable)
                self.check_push(self.project, "unavailable")

        asyncio.run(exercise())

    def test_refuses_indirect_tracking_and_ambiguous_destinations(self):
        self.upstream()
        local = commit(self.project, "mine")
        tracking = "refs/remotes/origin/main"
        git(self.project, "symbolic-ref", tracking, "refs/heads/main")
        self.assertEqual(catalog.inspect("sample")["status"], "unavailable")
        self.check_push(self.project, "unavailable")
        self.assertEqual(git(self.project, "symbolic-ref", tracking), "refs/heads/main")
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        git(self.project, "symbolic-ref", "--delete", tracking)
        git(self.project, "symbolic-ref", "refs/remotes/origin/HEAD", tracking)
        self.assertEqual(t3_upstream.resolve(self.project, URL, "HEAD"), ("unavailable", None))
        self.assertEqual(git(self.project, "symbolic-ref", "refs/remotes/origin/HEAD"), tracking)
        git(self.project, "config", "remote.origin.pushurl", "https://github.com/org/other")
        self.check_push(self.project, "destinations differ")
        git(self.project, "config", "url.https://example.org/.insteadOf", "https://github.com/")
        self.assertEqual(catalog.inspect("sample")["status"], "unavailable")
        with patch.object(os, "getuid", return_value=1234), self.assertRaises(PermissionError):
            catalog.inspect("sample")

    def test_two_coordinators_and_worker(self):
        bare = self.upstream()
        first, second = self.root / "first", self.root / "second"
        for folder in (first, second):
            info = catalog.inspect("sample")
            self.assertEqual(info["status"], "verified")
            catalog.snapshot("sample", folder, info)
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
        self.assertIn("verified", self.check_push(first))
        self.assertEqual(git(bare, "rev-parse", "main"), self.base)
        git(first, "push", "-q", bare.as_uri(), "main")
        self.check_push(second, "Remote changes")
        self.assertEqual(git(second, "rev-parse", "HEAD"), other)
        self.assertEqual((second / "draft").read_text(), "mine")
        (self.project / "code").write_text("Linux WIP")
        info = catalog.inspect("sample")
        self.assertEqual(info["commit"], new)
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), self.base)
        self.assertEqual((self.project / "code").read_text(), "Linux WIP")
        bare.rename(self.root / "offline")
        cached = catalog.inspect("sample")
        self.assertEqual(cached["status"], "offline-cache")
        self.assertEqual(cached["commit"], new)
        self.check_push(first, "offline-cache")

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
        git(self.root, "clone", "-q", bare.as_uri(), writer)
        (writer / ".env.example").write_text("template")
        (writer / "fixture.key").write_text("fixture")
        (writer / ".gitignore").write_text(".env\n")
        new = commit(writer, "remote")
        git(writer, "push", "-q", "origin", "main")
        local = commit(self.project, "local")
        (self.project / ".git/info/exclude").write_text(".env\n")
        (self.project / ".env").write_text("ignored")
        (self.project / "untracked").write_text("secret")
        info = catalog.inspect("sample")
        self.assertEqual((info["ahead"], info["behind"]), (1, 1))
        self.assertEqual(info["commit"], new)
        catalog.snapshot("sample", fresh, info, seeded=True)
        self.assertEqual((fresh / "code").read_text(), "remote")
        self.assertTrue((fresh / "node_modules/tool").exists())
        self.assertEqual((fresh / ".env.example").read_text(), "template")
        self.assertEqual((fresh / "fixture.key").read_text(), "fixture")
        for path in (".env", "untracked"):
            self.assertFalse((fresh / path).exists())
        self.assertEqual(git(fresh, "status", "--porcelain"), "")
        self.assertEqual(git(image, "rev-parse", "HEAD"), self.base)
        self.assertEqual(git(self.project, "rev-parse", "HEAD"), local)
        for name in ("t3code", "dotfiles"):
            shutil.copytree(self.project, self.repos / name)
            self.assertEqual(catalog.inspect(name)["commit"], new)
            self.assertEqual(git(self.repos / name, "rev-parse", "HEAD"), local)

    def test_unchanged_image_repairs_ssh_origin_once(self):
        self.upstream()
        git(self.project, "remote", "set-url", "origin", "ssh://git@github.com/org/demo.git")
        info = catalog.inspect("sample")
        self.assertEqual(info["url"], URL)
        image = self.root / "image"
        catalog.snapshot("sample", image, info)
        git(image, "remote", "set-url", "origin", "git@github.com:org/demo.git")
        catalog.snapshot("sample", image, info, seeded=True)
        self.assertEqual(git(image, "remote", "get-url", "origin"), URL)
        config = image / ".git/config"
        os.utime(config, (1, 1))
        catalog.snapshot("sample", image, info, seeded=True)
        self.assertEqual(config.stat().st_mtime, 1)

    def test_shallow_import_and_refresh_preserve_history_boundary(self):
        bare = self.upstream()
        tip = commit(self.project, "new")
        shallow = self.repos / "shallow"
        git(self.root, "clone", "-q", "--depth=1", self.project.as_uri(), shallow)
        git(shallow, "remote", "set-url", "origin", URL)
        with patch.object(t3_upstream, "advertised", side_effect=sp.TimeoutExpired("fetch", 8)):
            info = catalog.inspect("shallow")
        self.assertEqual((info["status"], info["commit"]), ("offline-cache", tip))
        dest = self.archive / "snapshot"
        catalog.snapshot("shallow", dest, info)
        self.assertEqual(git(dest, "rev-list", "HEAD"), tip)
        self.assertFalse((dest / ".git/logs/HEAD").exists())
        next_tip = commit(self.project, "advance")
        git(self.project, "push", "-q", bare.as_uri(), "main")
        info = catalog.inspect("shallow")
        self.assertEqual((info["status"], info["commit"]), ("verified", next_tip))
        self.assertEqual(git(shallow, "rev-list", "origin/main"), next_tip + "\n" + tip)
        self.assertEqual(git(shallow, "rev-parse", "HEAD"), tip)

    def test_record_base_outside_git_is_quiet(self):
        result = sp.run([sys.executable, "-I", "-B", CLI, "record-base"], cwd=self.repos, capture_output=True)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_parallel_refreshes_share_only_a_check_that_has_not_started(self):
        async def exercise():
            with patch.dict(catalog.latest, clear=True), patch.object(
                    asyncio, "create_subprocess_exec") as spawn, patch.object(catalog.time, "time") as now:
                now.return_value = 100
                proc = spawn.return_value
                proc.returncode = 0
                started, release = asyncio.Event(), asyncio.Event()

                async def receive():
                    version = "next" if started.is_set() else "first"
                    started.set()
                    await release.wait()
                    return json.dumps(dict(status="verified", commit=version)).encode(), None

                proc.communicate.side_effect = receive
                first = asyncio.create_task(catalog.refresh("sample"))
                same = asyncio.create_task(catalog.refresh("sample"))
                await started.wait()
                other = asyncio.create_task(catalog.refresh("sample"))
                later = asyncio.create_task(catalog.refresh("sample"))
                first.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await first
                release.set()
                self.assertEqual((await same)["commit"], "first")
                self.assertEqual((await other)["commit"], "next")
                self.assertEqual((await later)["commit"], "next")
                self.assertEqual(spawn.await_count, 2)

                async def fail():
                    started.set()
                    await release.wait()
                    raise OSError("unavailable")

                started.clear()
                release.clear()
                proc.communicate.side_effect = fail
                background = asyncio.create_task(catalog.refresh("sample", background=True))
                await started.wait()
                proc.communicate.side_effect = receive
                asyncio.get_running_loop().call_soon(release.set)
                self.assertEqual((await catalog.refresh("sample"))["commit"], "next")
                with self.assertRaises(OSError):
                    await background
                self.assertEqual(spawn.await_count, 4)
        asyncio.run(exercise())

    def test_cancelled_import_reaps_each_helper_before_removing_private_files(self):
        async def exercise(command):
            launch = asyncio.create_subprocess_exec
            remove = shutil.rmtree
            started = asyncio.Event()
            running = None
            observed = []

            async def spawn(*args, **kwargs):
                nonlocal running
                if command not in args:
                    return await launch("/usr/bin/true", **kwargs)
                running = await launch(sys.executable, "-I", "-B", "-c",
                                       "import signal; signal.pause()", **kwargs)
                if command == "/usr/bin/python3":
                    started.set()  # Cancel while the caller still awaits the handle.
                else:
                    wait = running.wait

                    async def waiting():
                        started.set()
                        return await wait()

                    running.wait = waiting
                return running

            def cleanup(path):
                observed.append(running.returncode)
                remove(path)

            with patch.object(catalog, "refresh", return_value={"commit": self.base}), patch.object(
                    os, "chown"), patch.object(asyncio, "create_subprocess_exec", spawn), patch.object(
                    shutil, "rmtree", cleanup):
                task = asyncio.create_task(catalog.bring(self.session, "sample"))
                try:
                    await started.wait()
                    self.assertEqual(os.getpgid(running.pid), running.pid)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task
                    self.assertEqual(observed, [-signal.SIGKILL])
                    self.assertEqual(list(self.archive.iterdir()), [])
                finally:
                    if running is not None and running.returncode is None:
                        running.kill()
                        await running.wait()

        for command in ("/usr/bin/python3", "/usr/bin/cp"):
            with self.subTest(command=command):
                asyncio.run(exercise(command))

    def test_reopening_preserves_edits(self):
        local = self.session / ".repos/sample"
        local.mkdir()
        (local / "dirty").write_text("mine")
        result = asyncio.run(catalog.bring(self.session, "sample"))
        self.assertFalse(result["created"])
        self.assertEqual((local / "dirty").read_text(), "mine")
