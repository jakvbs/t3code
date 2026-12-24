"""Offline workspace checks with private homes, an actual SQLite store and GNU cp."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workspaces"))
import manager
import store

PROFILES = ".t3-fork/userdata/providers/antigravity"
TOKEN = "antigravity-acp/antigravity-oauth-token"
LOGINS = (".claude/.credentials.json", ".codex/auth.json", ".gemini/oauth_creds.json",
          ".gemini/antigravity-cli/antigravity-oauth-token", ".local/share/opencode/auth.json",
          ".pi/agent/auth.json", *(f"{PROFILES}/{letter * 64}/{TOKEN}" for letter in "af"))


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
        self.home = self.root / "linux"
        self.home.mkdir()
        self.mounts = []
        run = store.run

        def command(program, *args, **kwargs):
            if program == "mount":
                self.mounts.append(args[args.index("-o") + 1].split(",")[0])
                return
            if program != "cp":
                # Run as the test user without changing UID or groups.
                argv = [program, *args]
                self.assertEqual(argv[:len(store.USER)], store.USER)
                self.assertEqual(argv[-2], self.home)
                return run(*argv[len(store.USER):], **kwargs)
            # tmpfs and some CI filesystems cannot reflink.
            args = ["--reflink=auto" if arg == "--reflink=always" else arg for arg in args]
            return run(program, *args, **kwargs)

        patches = (patch.dict(os.environ, HOME=str(self.home)),
                   patch.object(manager, "RUN", self.root / "run"),
                   patch.multiple(store, HOME=self.home, ROOT=self.root, RUN=self.root / "run",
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

    def test_bridge_at_control_socket_startup(self):
        bridge = self.root / "t3-bridge"

        class Listening(Exception):
            pass

        def start(uid=os.getuid(), error=Listening):
            with (
                patch.multiple(manager, Store=lambda: self.store, RUN=self.root / "run", BRIDGE_UID=uid),
                patch.object(asyncio, "start_unix_server", side_effect=Listening),
                self.assertRaises(error),
            ):
                asyncio.run(manager.main())

        self.store.trial = True
        start()
        self.assertFalse(bridge.exists())
        self.store.trial = False
        start()
        self.assertEqual(list(bridge.iterdir()), [])
        self.assertEqual(bridge.stat().st_mode & 0o777, 0o755)
        inode = bridge.stat().st_ino
        lock = write(bridge, "lock")
        start()
        self.assertEqual(bridge.stat().st_ino, inode)
        self.assertEqual(lock.read_text(), "lock")

        start(uid=os.getuid() + 1, error=PermissionError)
        for mode in (0o775, 0o757):
            bridge.chmod(mode)
            start(error=PermissionError)
            self.assertEqual(bridge.stat().st_mode & 0o777, mode)
        bridge.rename(self.root / "original")
        bridge.symlink_to(self.home)
        start(error=NotADirectoryError)

    def prepare(self, owner, parent=None, predecessor=None):
        request = dict(op="prepare", owner=owner, parent=parent, predecessor=predecessor,
                       revision=owner if predecessor else None)
        with patch.object(manager.catalog, "primary", return_value={}):
            return asyncio.run(self.service().control(None, request))

    def service(self):
        with patch.object(manager, "Store", return_value=self.store):
            return manager.Manager()

    def test_restore_only_remounts_a_registered_owner_after_restart(self):
        parent, owner, retired, revision = (letter * 32 for letter in "abcd")
        self.prepare(parent)
        self.prepare(retired, parent)
        row = self.store.assign(owner, parent, retired, revision)
        write(self.upper(row), ".repos/project/dirty")
        (self.root / "run").rename(self.root / "before")
        (self.root / "run").mkdir()
        self.restart()
        control = self.service().control

        async def exercise():
            request = dict(op="restore", owner=owner)
            with self.assertRaises(PermissionError):
                await control(parent, request)
            for key, message, reason in ((retired, "transferred", "transferred"),
                                         ("e" * 32, "Unknown", "unassigned"), ("?", "Invalid", None)):
                with self.assertRaisesRegex(ValueError, message):
                    await control(None, dict(request, owner=key))
                # Only a conversation predating this registry can use its image history.
                # A retired or invalid owner must never look like an unassigned one.
                client, server = socket.socketpair()
                reader, writer = await asyncio.open_connection(sock=client)
                try:
                    writer.write(json.dumps(dict(request, owner=key)).encode() + b"\n")
                    writer.write_eof()
                    with patch.object(manager, "peer", return_value=None):
                        await self.service().handle(*await asyncio.open_connection(sock=server))
                    reply = json.loads(await reader.readline())
                    self.assertIn(message, reply["error"])
                    self.assertEqual(reply.get("reason"), reason)
                finally:
                    writer.close()
                    await writer.wait_closed()
            with (patch.object(self.store, "volume", side_effect=AssertionError),
                  patch.object(manager.catalog, "primary", side_effect=AssertionError),
                  patch.object(manager.catalog, "bring", side_effect=AssertionError)):
                self.assertEqual(await control(None, request), row)
                self.assertEqual(await control(None, dict(request, revision=parent, predecessor=parent,
                                                          cwd=str(manager.HOME / ".repos/project"))), row)
            self.assertEqual((self.upper(row) / ".repos/project/dirty").read_text(), ".repos/project/dirty")
            alias = self.root / "run" / owner
            self.assertEqual((alias / "home").resolve(), self.upper(row).parent / "home")
            self.assertEqual((alias / "data").resolve(), self.upper(row).parent / "data")
            self.assertEqual(json.loads((alias / "session/context.json").read_text())["taskRevision"], revision)
            self.assertEqual(self.store.revision(owner), revision)
            self.assertEqual(len(list((self.root / "work").iterdir())), 2)

        asyncio.run(exercise())

    def test_snapshot_is_private_until_copy_finishes(self):
        parent, owner, other = (letter * 32 for letter in "abc")
        source = self.prepare(parent)
        write(self.upper(source), "dirty")
        self.prepare(other)
        knobs = []
        for i in ("0", "1"):
            scope = self.root / f"scopes/app.slice/t3code-test-owner{parent}-0000000{i}.scope"
            write(scope, "cgroup.events").write_text("populated 1\nfrozen 1\n")
            knob = write(scope, "cgroup.freeze")
            knob.write_text(i)
            knobs.append(knob)

        async def exercise():
            service = self.service()
            control = service.control
            request = dict(op="prepare", owner=owner, parent=parent)
            loop = asyncio.get_running_loop()
            spawn = store.sp.Popen
            main = threading.get_ident()

            def command(args, **kwargs):
                if args[0] != "cp":
                    return spawn(args, **kwargs)
                self.assertNotEqual(threading.get_ident(), main, "cp blocked the event loop")
                self.assertIn("--parents", args)
                process = spawn([sys.executable, "-I", "-B", "-c",
                                 "import os,sys; sys.stdin.read(1) == '0' or sys.exit(1); "
                                 "os.execvp('cp', sys.argv[1:])", *args],
                                stdin=store.sp.PIPE, **kwargs)
                loop.call_soon_threadsafe(started.set_result, process)
                return process

            async def through_socket(sock):
                reader, writer = await asyncio.open_unix_connection(sock=sock)
                with patch.object(manager, "peer", return_value=None):
                    await service.handle(reader, writer)
                await writer.wait_closed()

            def discard(base):
                self.assertNotEqual(threading.get_ident(), main, "cleanup blocked the event loop")
                self.assertIsNotNone(process.returncode)
                self.assertEqual([k.read_text() for k in knobs], ["0", "1"])
                remove(base)

            remove = store.discard
            for outcome in ("cancel", "disconnect", "timeout", "failure", "revision", "retired", "success"):
                started = loop.create_future()
                deadline = asyncio.timeout(60)
                with (self.subTest(outcome=outcome), patch.object(store.sp, "Popen", command),
                      patch.object(store, "discard", discard), patch.object(asyncio, "timeout", return_value=deadline)):
                    if outcome in ("disconnect", "success"):
                        client, server = socket.socketpair()
                        self.addCleanup(client.close)
                        client.sendall(json.dumps(request).encode() + b"\n")
                        client.shutdown(socket.SHUT_WR)
                        task = asyncio.create_task(through_socket(server))
                    else:
                        task = asyncio.create_task(control(None, request))
                    await asyncio.wait((task, started), return_when=asyncio.FIRST_COMPLETED)
                    if task.done():
                        await task
                        self.fail("Published without waiting for cp")
                    process = started.result()
                    self.assertFalse(service.lock.locked())
                    self.assertIsNone(self.store.get(owner))
                    self.assertFalse((self.root / "run" / owner).exists())
                    self.assertEqual([k.read_text() for k in knobs], ["1", "1"])
                    self.assertEqual((await control(None, dict(op="status")))["image"], "initial")
                    self.assertEqual(await control(None, dict(op="ports", owner=other)), {"ports": []})
                    if outcome == "cancel":
                        task.cancel()
                        loop.call_soon(task.cancel)
                        with self.assertRaises(asyncio.CancelledError):
                            await task
                    elif outcome == "disconnect":
                        client.close()
                        await task
                    elif outcome == "timeout":
                        deadline.reschedule(loop.time())
                        with self.assertRaisesRegex(TimeoutError, "timed out"):
                            await task
                    else:
                        if outcome == "revision":
                            self.store.assign(parent, None, None, "d" * 32)
                        if outcome == "retired":
                            with self.store.db:
                                self.store.db.execute("INSERT INTO retired VALUES(?, ?)", (owner, other))
                        if outcome == "success":
                            duplicate = asyncio.create_task(control(None, request))
                            restored = asyncio.create_task(control(None, dict(op="restore", owner=owner)))
                        process.stdin.write(b"1" if outcome == "failure" else b"0")
                        process.stdin.flush()
                        if outcome == "success":
                            _, again, resumed = await asyncio.gather(task, duplicate, restored)
                            child = json.loads(client.recv(4096))
                            self.assertEqual(child, again)
                            self.assertEqual(child, resumed)
                            self.assertEqual((self.upper(child) / "dirty").read_text(), "dirty")
                        else:
                            error = store.sp.CalledProcessError if outcome == "failure" else ValueError
                            with self.assertRaises(error):
                                await task
                            if outcome == "retired":
                                with self.store.db:
                                    self.store.db.execute("DELETE FROM retired WHERE owner=?", (owner,))
                    self.assertIsNotNone(process.returncode)
                    self.assertEqual([k.read_text() for k in knobs], ["0", "1"])
                    if outcome != "success":
                        self.assertIsNone(self.store.get(owner))
                        self.assertFalse((self.root / "run" / owner).exists())
                        self.assertEqual(len(list((self.root / "work").iterdir())), 2)

        asyncio.run(exercise())

    def test_an_import_only_blocks_readers_that_need_its_result(self):
        parent, child, sibling = (c * 32 for c in "abc")
        row = self.prepare(parent)

        async def exercise():
            service = self.service()
            control = service.control
            started, release = asyncio.Event(), asyncio.Event()

            async def bring(home, name):
                if name == "slow":
                    started.set()
                    await release.wait()
                return {"name": name}

            async def quick():
                async with asyncio.timeout(1):
                    self.assertEqual(await control(None, dict(op="restore", owner=parent)), row)
                    self.assertEqual(await control(parent, dict(op="enter", repository="fast")), row)

            with (patch.object(manager.catalog, "bring", bring),
                  patch.object(service, "enter", side_effect=lambda owner, volume: volume)):
                new = asyncio.create_task(control(None, dict(op="prepare", owner=child, parent=parent,
                                                            cwd=str(manager.HOME / ".repos/slow"))))
                try:
                    await asyncio.wait_for(started.wait(), 3)
                    self.assertIsNone(self.store.get(child))
                    await quick()
                    async with asyncio.timeout(3):
                        await control(None, dict(op="prepare", owner=sibling, parent=parent))
                finally:
                    release.set()
                    await new

                started.clear()
                release.clear()
                pending = asyncio.create_task(service.bring(parent, "slow"))
                try:
                    await asyncio.wait_for(started.wait(), 1)
                    await quick()
                    waiting = asyncio.Event()
                    wait = asyncio.wait

                    async def blocked(tasks):
                        waiting.set()
                        return await wait(tasks)

                    with patch.object(asyncio, "wait", blocked):
                        snapshot = asyncio.create_task(control(None, dict(op="prepare", owner="e" * 32,
                                                                          parent=parent)))
                        await asyncio.wait_for(waiting.wait(), 1)
                    await quick()
                    self.assertFalse(snapshot.done())
                finally:
                    release.set()
                    await pending
                await snapshot
                self.assertFalse(service.imports)

                started.clear()
                release.clear()
                late = "f" * 32
                marker = write(self.upper(row), "before-next-turn")
                staged = asyncio.create_task(control(None, dict(op="prepare", owner=late, parent=parent,
                                                               cwd=str(manager.HOME / ".repos/slow"))))
                try:
                    await asyncio.wait_for(started.wait(), 3)
                    async with asyncio.timeout(1):
                        await control(None, dict(op="prepare", owner=parent, revision="d" * 32))
                        marker.write_text("next turn")
                finally:
                    release.set()
                snapshot = await staged
                self.assertEqual((self.upper(snapshot) / marker.name).read_text(), marker.name)
                self.assertEqual(self.store.revision(parent), "d" * 32)
                self.assertEqual(self.store.revision(late), late)

        asyncio.run(exercise())

    def test_duplicate_prepare_never_holds_the_parent_while_waiting_for_a_child(self):
        parent = "c" * 32
        row = self.prepare(parent)

        async def exercise():
            service = self.service()
            for child in ("a" * 32, "e" * 32):
                started, release, queued = asyncio.Event(), asyncio.Event(), asyncio.Event()
                request = dict(op="prepare", owner=child, parent=parent, cwd=str(manager.HOME / ".repos/slow"))

                async def bring(home, name):
                    started.set()
                    await release.wait()

                async def again():
                    queued.set()
                    return await service.control(None, request)

                with self.subTest(child=child), patch.object(manager.catalog, "bring", bring):
                    tasks = [asyncio.create_task(service.control(None, request))]
                    try:
                        await asyncio.wait_for(started.wait(), 3)
                        tasks.append(asyncio.create_task(again()))
                        await asyncio.wait_for(queued.wait(), 1)
                        async with asyncio.timeout(1):
                            self.assertEqual(await service.control(None, dict(op="restore", owner=parent)), row)
                        self.assertTrue(all(not task.done() for task in tasks))
                    finally:
                        release.set()
                        results = await asyncio.gather(*tasks)
                    self.assertEqual(results[0], results[1])

        asyncio.run(exercise())

    def test_transfer_during_import_invalidates_the_source_volume(self):
        root, parent, successor, child = (c * 32 for c in "abcd")
        self.prepare(root)
        self.prepare(parent, root)

        async def exercise():
            service = self.service()

            async def transfer(home, name):
                await service.control(None, dict(op="prepare", owner=successor, parent=root,
                                                 predecessor=parent, revision=successor))

            with patch.object(manager.catalog, "bring", transfer), self.assertRaises(store.TransferredWorkspace):
                await service.control(None, dict(op="prepare", owner=child, parent=parent,
                                                 cwd=str(manager.HOME / ".repos/project")))
            self.assertIsNone(self.store.get(child))
            self.assertFalse((self.root / "run" / child).exists())
            self.assertEqual(len(list((self.root / "work").iterdir())), 2)

        asyncio.run(exercise())

    def test_only_unpublished_independent_volumes_get_catalog_commits(self):
        owner, child, successor = "a" * 32, "b" * 32, "c" * 32
        request = dict(op="prepare", owner=owner)
        spawn = asyncio.create_subprocess_exec

        async def exercise():
            service = self.service()
            control = service.control
            started = asyncio.Queue()
            return_handle = asyncio.Event()

            async def command(*args, **kwargs):
                self.assertEqual(list(args[:len(store.USER)]), store.USER)
                self.assertEqual(args[-3], "seed")
                write(args[-2].parent / "upper", ".repos/project/code")
                process = await spawn(sys.executable, "-I", "-B", "-c",
                                      "import sys; sys.exit(int(sys.stdin.read(1)))",
                                      stdin=asyncio.subprocess.PIPE, **kwargs)
                started.put_nowait(process)
                await return_handle.wait()
                return process

            seeds = {"project": {"commit": "1" * 40}}
            with patch.object(manager.catalog, "primary", return_value=seeds), patch.object(
                    asyncio, "create_subprocess_exec", side_effect=command) as launch:
                for outcome in ("cancel-spawn", "cancel", "failure", "success"):
                    task = asyncio.create_task(control(None, request))
                    process = await started.get()
                    self.assertFalse(service.lock.locked())
                    self.assertIsNone(self.store.get(owner))
                    self.assertFalse((self.root / "run" / owner / "home").is_symlink())
                    self.assertEqual(await control(None, dict(op="ports", owner=child)), {"ports": []})
                    if outcome == "success":
                        break
                    if outcome.startswith("cancel"):
                        task.cancel()
                        return_handle.set()
                        try:
                            with self.assertRaises(asyncio.CancelledError):
                                await task
                            self.assertIsNotNone(process.returncode)
                        finally:
                            if process.returncode is None:
                                process.kill()
                                await process.wait()
                    else:
                        process.stdin.write(b"1")
                        with self.assertRaises(RuntimeError):
                            await task
                    self.assertIsNotNone(process.returncode)
                    self.assertEqual(list((self.root / "work").iterdir()), [])

                duplicate = asyncio.create_task(control(None, request))
                process.stdin.write(b"0")
                parent, resumed = await asyncio.gather(task, duplicate)
                self.assertEqual(parent, resumed)
                self.assertEqual(len(list((self.root / "work").iterdir())), 1)
                code = self.upper(parent) / ".repos/project/code"
                code.write_text("pending")
                await control(None, request)
                first = await control(None, dict(op="prepare", owner=child, parent=owner))
                moved = await control(None, dict(op="prepare", owner=successor, parent=owner,
                                                 predecessor=child, revision="d" * 32))
                self.assertEqual(first["id"], moved["id"])
                self.assertEqual((self.upper(moved) / ".repos/project/code").read_text(), "pending")
                self.assertEqual(code.read_text(), "pending")
                with self.assertRaisesRegex(ValueError, "transferred"):
                    await control(None, dict(op="prepare", owner=child))
                self.assertEqual(launch.await_count, 4)

        asyncio.run(exercise())

    def test_child_gets_only_the_non_private_delta(self):
        parent = self.prepare("a" * 32)
        source = self.root / "work" / parent["id"] / "upper"
        private = [*LOGINS, ".claude/session", ".codex/session", ".gemini/log", ".pi/agent/sessions/run.jsonl",
                   ".bb/pi-bridge-sessions/run.jsonl", ".t3/dev/providers/log",
                   ".t3/userdata/providers/log", ".t3-fork/userdata/account",
                   ".config/opencode/settings", ".local/share/opencode/db", ".local/state/opencode/log",
                   ".cache/opencode/data", ".local/share/legible/session-search/index.db",
                   ".local/share/legible/session-search/index.db-wal"]
        keep = [".repos/project/dirty", ".bb/settings", ".t3/dev/file", ".t3/userdata/file",
                ".t3-fork/worktrees/change", ".local/share/legible/other/file", ".local/bin/tool"]
        for name in private + keep:
            write(source, name)
        (source / "link").symlink_to(".repos/project/dirty")
        child = self.prepare("b" * 32, parent["owner"])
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

    def upper(self, row):
        return self.root / "work" / row["id"] / "upper"

    def test_new_volumes_get_private_current_linux_logins(self):
        for name in (*LOGINS, ".codex/config.toml", ".claude/projects/session",
                     f"{PROFILES}/{'A' * 64}/{TOKEN}", f"{PROFILES}/short/{TOKEN}"):
            write(self.home, name).chmod(0o644)
        parent = self.prepare("a" * 32)
        for name in LOGINS:
            login = self.upper(parent) / name
            self.assertEqual(login.read_text(), name)
            self.assertEqual(login.stat().st_mode & 0o777, 0o600)
            login.write_text("parent")
            self.assertEqual((self.home / name).read_text(), name)
            (self.home / name).write_text("current")
        child = self.prepare("b" * 32, parent["owner"])
        target = self.upper(child)
        self.assertEqual({str(p.relative_to(target)) for p in target.rglob("*") if p.is_file()},
                         set(LOGINS))
        for name in LOGINS:
            self.assertEqual((target / name).read_text(), "current")
            self.assertEqual((target / name).stat().st_mode & 0o777, 0o600)
            (target / name).write_text("child")
            self.assertEqual((self.upper(parent) / name).read_text(), "parent")
            self.assertEqual((self.home / name).read_text(), "current")
            (self.home / name).unlink()
        logged_out = self.prepare("c" * 32, parent["owner"])
        for name in LOGINS:
            self.assertFalse(os.path.lexists(self.upper(logged_out) / name))

    def test_remount_and_transfer_keep_the_same_volume_and_login(self):
        parent, child, successor = "a" * 32, "b" * 32, "c" * 32
        login = write(self.home, LOGINS[0])
        self.prepare(parent)
        first = self.prepare(child, parent)
        local = self.upper(first) / LOGINS[0]
        local.write_text("private")
        login.unlink()
        login.symlink_to(self.root / "missing")
        self.restart()
        self.prepare(child)
        moved = self.prepare(successor, parent, predecessor=child)
        self.assertEqual(moved["id"], first["id"])
        self.assertEqual(local.read_text(), "private")
        self.assertFalse((self.root / "run" / child / "home").is_symlink())
        with self.assertRaisesRegex(ValueError, "transferred"):
            self.prepare(child)
        self.assertEqual(self.mounts, [f"lowerdir={self.root}/images/initial/home"] * 4)

    def test_trial_never_reads_owner_logins(self):
        (self.root / "current").write_text("check")
        (self.root / "images/check/home").mkdir(parents=True)
        write(self.home, LOGINS[0])
        (self.home / ".codex").symlink_to(self.root / "missing")
        self.restart()
        parent = self.prepare("a" * 32)
        self.assertFalse((self.upper(parent) / LOGINS[0]).exists())
        write(self.upper(parent), LOGINS[0])
        child = self.prepare("b" * 32, parent["owner"])
        self.assertFalse((self.upper(child) / LOGINS[0]).exists())

    def test_unsafe_login_paths_fail_before_registration(self):
        owner = "a" * 32
        write(self.home, LOGINS[0])
        outside = write(self.root, "outside/auth.json")
        profile = self.home / ".codex"
        login = profile / "auth.json"

        def rejected(kind):
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "provider logins"):
                self.prepare(owner)
            self.assertIsNone(self.store.get(owner))

        profile.symlink_to(outside.parent)
        rejected("profile link")
        profile.unlink()
        profile.mkdir()
        login.symlink_to(outside)
        rejected("file link")
        login.unlink()
        os.link(outside, login)
        rejected("hard link")
        login.unlink()
        os.mkfifo(login)
        rejected("fifo")
        self.assertEqual(list((self.root / "work").iterdir()), [])
        self.assertEqual(self.mounts, [])
        self.assertEqual(outside.read_text(), "outside/auth.json")

    def test_missing_parent_starts_clean_and_uses_current_logins(self):
        write(self.home, LOGINS[-1])
        row = self.prepare("a" * 32, "b" * 32)
        self.assertEqual((self.upper(row) / LOGINS[-1]).read_text(), LOGINS[-1])
        self.assertIsNone(self.store.get("b" * 32))

    def test_cleanup_stops_at_registration_and_never_follows_cloned_links(self):
        parent = self.prepare("a" * 32)
        child = "b" * 32
        outside = write(self.root, "outside/keep")

        def partial_clone(owner, source, target, **kwargs):
            (target / "link").symlink_to(outside.parent)
            raise OSError("clone failed")

        with patch.object(store, "clone", partial_clone), self.assertRaisesRegex(OSError, "clone"):
            self.prepare(child, parent["owner"])
        self.assertEqual(outside.read_text(), "outside/keep")
        self.assertEqual(list((self.root / "work").iterdir()), [self.upper(parent).parent])
        self.assertIsNone(self.store.get(child))
        with patch.object(self.store, "mount", side_effect=OSError("mount")), self.assertRaises(OSError):
            self.prepare(child, parent["owner"])
        self.assertIsNone(self.store.get(child))
        self.assertFalse((store.RUN / child).exists())
        self.assertEqual(list((self.root / "work").iterdir()), [self.upper(parent).parent])

        alias = store.RUN / child
        alias.symlink_to(outside.parent)
        with self.assertRaises(FileExistsError):
            self.prepare(child, parent["owner"])
        self.assertEqual(alias.readlink(), outside.parent)
        self.assertEqual(list(outside.parent.iterdir()), [outside])
        alias.unlink()

        install = self.store.install

        @contextmanager
        def interrupted(*args):
            with install(*args) as row:
                yield row
            raise asyncio.CancelledError

        with patch.object(self.store, "install", interrupted), self.assertRaises(asyncio.CancelledError):
            self.prepare(child, parent["owner"])
        self.restart()
        self.assertTrue(self.upper(self.store.get(child)).is_dir())
        self.assertTrue((alias / "home").is_symlink())

    def test_new_workspace_requires_a_mounted_and_imported_project(self):
        parent, child, revision = (letter * 32 for letter in "abc")
        source = self.prepare(parent)
        service = self.service()
        alias = store.RUN / child
        cwd = str(manager.HOME / ".repos/demo")
        request = dict(op="prepare", owner=child, parent=parent, revision=revision, cwd=cwd)

        def unpublished():
            self.assertIsNone(self.store.get(child))
            self.assertEqual(self.store.revision(child), child)
            self.assertFalse(alias.exists())
            self.assertEqual(list((self.root / "work").iterdir()), [self.upper(source).parent])

        async def exercise():
            with self.assertRaises(ValueError):
                await service.control(None, dict(request, cwd="/outside"))
            unpublished()

            with patch.object(manager.catalog, "bring", side_effect=asyncio.CancelledError):
                with self.assertRaises(asyncio.CancelledError):
                    await service.control(None, request)
            unpublished()

            async def bring(home, name):
                self.assertEqual(name, "demo")
                self.assertEqual(home.parent.parent, self.root / "work")
                self.assertEqual(home.name, "home")
                self.assertFalse(service.lock.locked())
                self.assertFalse(self.store.db.in_transaction)
                self.assertFalse(alias.exists())
                self.assertIsNone(self.store.get(child))
                write(home, ".repos/demo/code")

            class DisconnectedAfterMount:
                def poll(self, timeout):
                    return (alias / "session/project").exists()

            with patch.object(manager.catalog, "bring", bring):
                with self.assertRaises(ConnectionError):
                    await service.control(None, request, DisconnectedAfterMount())
                unpublished()

                with self.store.db:
                    self.store.db.execute("""CREATE TRIGGER reject_revision BEFORE INSERT ON revisions
                                             BEGIN SELECT RAISE(ABORT, 'revision failed'); END""")
                with self.assertRaisesRegex(store.sqlite3.IntegrityError, "revision failed"):
                    await service.control(None, request)
                unpublished()
                self.store.db.execute("DROP TRIGGER reject_revision")
                row = await service.control(None, request)
            self.assertEqual(self.store.get(child)["id"], row["id"])
            self.assertEqual(self.store.revision(child), revision)
            self.assertEqual((alias / "session/project").read_text(), cwd)
            self.assertEqual(json.loads((alias / "session/context.json").read_text())["taskRevision"], revision)
            self.assertTrue((alias / "home/.repos/demo/code").is_file())

        asyncio.run(exercise())

    def test_nested_profile_links_block_seeding_and_staging(self):
        outside = self.root / "outside"
        login = write(outside, TOKEN)
        lower = self.root / "images/initial/home"
        for root in (self.home, lower):
            profile = root / PROFILES / ("a" * 64)
            profile.parent.mkdir(parents=True)
            profile.symlink_to(outside)
            if root == self.home:
                with self.assertRaisesRegex(ValueError, "provider logins"):
                    self.prepare("a" * 32)
                self.assertEqual(list((self.root / "work").iterdir()), [])
            else:
                with self.assertRaisesRegex(ValueError, "image"):
                    self.restart()
            with self.assertRaises((ValueError, OSError)):
                store.stage_accounts(self.home, lower)
            self.assertEqual(login.read_text(), TOKEN)
            profile.unlink()

    def test_account_staging_excludes_logins_even_after_profiles_disappear(self):
        lower = self.root / "images/initial/home"
        history = (".gemini/settings.json", ".codex/history.jsonl", ".claude/projects/session",
                   f"{PROFILES}/{'a' * 64}/antigravity-acp/brain/id/.system_generated/logs/transcript.jsonl")
        for name in (*LOGINS, *history):
            write(self.home, name)
        store.stage_accounts(self.home, lower)
        for name in LOGINS:
            self.assertFalse(os.path.lexists(lower / name), name)
            write(lower, name)
        self.home.rename(self.root / "previous")
        self.home.mkdir()
        store.stage_accounts(self.home, lower)
        for name in LOGINS:
            self.assertFalse(os.path.lexists(lower / name), name)
        for name in history:
            self.assertEqual((lower / name).read_text(), name)

    def test_stale_image_login_cannot_reappear_after_logout(self):
        lower = self.root / "images/initial/home"
        for name in LOGINS:
            stale = write(lower, name)
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "image"):
                self.restart()
            stale.unlink()

    def test_startup_rejects_mixed_registry_without_migrating_it(self):
        self.prepare("a" * 32)
        child = self.prepare("b" * 32, "a" * 32)
        with self.store.db:
            self.store.db.execute("UPDATE workspaces SET image='old' WHERE id=?", (child["id"],))
        with self.assertRaisesRegex(ValueError, "current image"):
            self.restart()
        self.assertTrue(self.upper(child).is_dir())
        self.assertEqual(len(self.mounts), 2)

    def test_stale_rows_cannot_mount_clone_or_transfer(self):
        parent, child, successor = "a" * 32, "b" * 32, "c" * 32
        self.prepare(parent)
        row = self.prepare(child, parent)
        self.store.db.execute("UPDATE workspaces SET image='old' WHERE owner=?", (child,))
        with patch.object(os.path, "ismount", return_value=True):
            with self.assertRaisesRegex(ValueError, "current image"):
                self.store.mount(dict(row, image="old"))
        with self.assertRaisesRegex(ValueError, "current image"):
            self.prepare(child)
        with self.assertRaisesRegex(ValueError, "current image"):
            self.prepare(successor, child)
        with self.assertRaisesRegex(ValueError, "current image"):
            self.prepare(successor, parent, predecessor=child)
        self.assertTrue((self.root / "run" / child / "home").is_symlink())
        self.assertIsNone(self.store.get(successor))
        self.assertEqual(len(list((self.root / "work").iterdir())), 2)
        self.assertEqual(len(self.mounts), 2)

    def test_invalid_stored_image_cannot_select_a_lower_directory(self):
        owner = "a" * 32
        self.prepare(owner)
        for name in ("../other", "other:lower", "other,upperdir=x"):
            self.store.db.execute("UPDATE workspaces SET image=?", (name,))
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.prepare(owner)
            with self.subTest(name=name, child=True), self.assertRaises(ValueError):
                self.prepare("b" * 32, owner)
        self.assertEqual(len(self.mounts), 1)


if __name__ == "__main__":
    unittest.main()
