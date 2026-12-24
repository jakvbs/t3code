"""Run real job shells with only the cgroup filesystem and install prefix relocated."""
import os
from pathlib import Path
import select
import signal
import socket
import sqlite3
import subprocess as sp
import tempfile
import unittest

JOBS = Path(__file__).resolve().parents[1] / "jobs"


class Jobs(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.group = self.root / "membership"
        self.db = self.root / "output.sqlite"
        for source in JOBS.glob("*.c"):
            code = source.read_text().replace("/opt/t3/jobs", str(self.root))
            sp.run(["cc", "-shared", "-fPIC", "-O2", "-x", "c", "-", "-o", self.root / (source.stem + ".so")],
                   input=code.encode(), check=True)
        for name in ("entry.sh", "bash", "capture.py", "deadline.py"):
            script = (JOBS / name).read_text().replace("/opt/t3/jobs", str(self.root))
            script = script.replace("/sys/fs/cgroup", str(self.root)).replace("/proc/self/cgroup", str(self.group))
            script = script.replace("/proc/{leader}/cgroup", str(self.group))
            script = script.replace('> "$dir/cgroup.procs" || return 1',
                                    '> "$dir/cgroup.procs" || return 1\n'
                                    '  touch "$dir/cgroup.kill"\n'
                                    f'  echo "0::${{dir#{self.root}}}" > {self.group}')
            (self.root / name).write_text(script)
        (self.root / "bash").chmod(0o700)

    def shell(self, script, *, provider="codex", wrapper=False, flags="-c", **kwargs):
        scope = f"/t3code-{provider}-owner{'a' * 32}-12345678.scope"
        (self.root / scope[1:]).mkdir(exist_ok=True)
        self.group.write_text(f"0::{scope}/runtime\n")
        env = dict(PATH="/usr/bin:/bin", HOME=str(self.root), BASH_ENV=str(self.root / "entry.sh"),
                   T3_JOB_DB=str(self.db), CODEX_TOOL_CALL_ID="test", CLAUDE_CODE_SESSION_ID="session")
        if wrapper:
            del env["BASH_ENV"]
        # A Node runner can give us a socket on stdin. Plain bash -c treats
        # that as a remote shell and skips BASH_ENV. Model the provider's fds.
        kwargs.setdefault("stdin", sp.DEVNULL)
        return sp.Popen([self.root / "bash" if wrapper else "/bin/bash", flags, script, "tool", "arg"],
                        cwd=self.root, env=env, **kwargs)

    def test_provider_socket_input(self):
        for provider in ("codex", "claude"):
            client, server = socket.socketpair()
            with self.subTest(provider=provider), client, server, tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
                # Codex uses a login shell. Claude selects the wrapper explicitly
                # and the shell must not consume the SDK's own RPC input.
                client.sendall(b"input")
                client.shutdown(socket.SHUT_WR)
                claude = provider == "claude"
                with self.shell("cat; printf result", provider=provider, wrapper=claude,
                                flags="-c" if claude else "-lc", stdin=server, stdout=out, stderr=err) as p:
                    self.assertEqual(p.wait(5), 0)
                    self.assertEqual(os.pread(out.fileno(), 16, 0), b"result" if claude else b"inputresult")
                if claude:
                    self.assertEqual(server.recv(5), b"input")
                self.assertIn("/job.", self.group.read_text())

    def test_file_ready_at_exit(self):
        for provider in ("claude", "codex", "pi", "acp", "opencode"):
            with self.subTest(provider=provider), tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
                with self.shell(r"printf 'a\377\0'; printf 'b\0\376' >&2; exit 17", provider=provider,
                                wrapper=provider != "codex", stdout=out, stderr=err) as p:
                    self.assertEqual(p.wait(5), 17)
                    self.assertEqual((os.pread(out.fileno(), 4, 0), os.pread(err.fileno(), 4, 0)),
                                     (b"a\xff\0", b"b\0\xfe"))

    def test_pipes_ready_at_exec_exit(self):
        self.db = self.root / "missing" / "output.sqlite"
        with self.shell("printf err >&2; exec printf out", stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.wait(5), 0)
            for stream, expected in ((p.stdout, b"out"), (p.stderr, b"err")):
                os.set_blocking(stream.fileno(), False)
                self.assertEqual(stream.read(), expected)

    def test_login_profile_and_tty(self):
        (self.root / ".bash_profile").write_text('printf x >> "$HOME/startup"; local_value=once; export VALUE=ok\n')
        master, slave = os.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        script = ('[[ -t 1 && ! -t 2 && $$ == "$BASHPID" && $- == *e* && $- == *u* ]] || exit 1; '
                  'printf tty; printf "%s" "$local_value" >&2; exec printenv VALUE >&2')
        with self.shell(script, flags="-leuc", stdout=slave, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=5), (None, b"onceok\n"))
            self.assertEqual(p.returncode, 0)
        self.assertEqual((self.root / "startup").read_bytes(), b"x")
        self.assertTrue(select.select([master], [], [], 1)[0])
        self.assertEqual(os.read(master, 3), b"tty")

    def test_wait_exec_and_logs(self):
        # Both asynchronous writers share a 128 KiB history window. Keep
        # both streams inside it even after replacing invalid UTF-8 bytes.
        data = b"a\xff\0" * 20000
        with self.shell('cat; wait; printf "%s:%s" "$0" "$1" >&2; exec printf end',
                        stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(data, timeout=5), (data + b"end", b"tool:arg"))
            self.assertEqual(p.returncode, 0)
        with sqlite3.connect(self.db) as db:
            def saved(stream):
                return b"".join(row[0] for row in db.execute(
                    "SELECT body FROM chunks WHERE stream=? ORDER BY seq", (stream,)))
            self.assertEqual(saved("stdout"), data.decode(errors="replace").encode() + b"end")
            self.assertEqual(saved("stderr"), b"tool:arg")
            self.assertEqual(db.execute("SELECT dropped FROM jobs").fetchall(), [(0,)])

    def test_delivery_is_independent_of_history_retention(self):
        data = b"a\xff\0" * 100000
        with self.shell("cat; exec printf end", stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(data, timeout=5), (data + b"end", b""))
            self.assertEqual(p.returncode, 0)
        history = data.decode(errors="replace").encode() + b"end"
        with sqlite3.connect(self.db) as db:
            tail = b"".join(row[0] for row in db.execute("SELECT body FROM chunks ORDER BY seq"))
            self.assertTrue(tail.endswith(b"end") and history.endswith(tail))
            self.assertLessEqual(len(tail), 128 * 1024)
            self.assertEqual(db.execute("SELECT total, dropped FROM jobs").fetchall(), [(len(history), 0)])

    def test_inherited_writers(self):
        # The background process waits for the consumer, holding both writers open.
        read, write = os.pipe()
        with self.shell(f"cat <&{read} & printf done; printf err >&2", pass_fds=(read,),
                        stdout=sp.PIPE, stderr=sp.PIPE) as p:
            os.close(read)
            try:
                out, err = p.communicate(timeout=6)
                self.assertEqual(out, b"done")
                self.assertTrue(err.startswith(b"err"))
                self.assertIn(b"still open", err)
            finally:
                os.close(write)
            self.assertEqual(p.returncode, 0)
        with sqlite3.connect(self.db) as db:
            self.assertGreater(db.execute("SELECT dropped FROM jobs").fetchone()[0], 0)

    def test_delayed_writers(self):
        # Delay the producers themselves. Inspect the result immediately at exit.
        script = "printf filtered > >(sleep .1; cat); (sleep .3; printf late >&2) &"
        with self.shell(script, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=6), (b"filtered", b"late"))
            self.assertEqual(p.returncode, 0)
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            with self.shell(script, provider="claude", wrapper=True, stdout=out, stderr=err) as p:
                self.assertEqual(p.wait(6), 0)
                self.assertEqual((os.pread(out.fileno(), 100, 0), os.pread(err.fileno(), 100, 0)),
                                 (b"filtered", b"late"))

    def test_slow_consumer(self):
        # A provider pauses after the job finishes, with a full output pipe.
        with self.shell("head -c 20480 /dev/zero", stdout=sp.PIPE, stderr=sp.PIPE,
                        pipesize=4096, bufsize=0) as p:
            # Progress at 1.1 s intervals outlasts the initial 4 s drain budget.
            for _ in range(4):
                self.assertTrue(select.select([p.stdout], [], [], 6)[0])
                select.select([], [], [], 1.1)
                self.assertEqual(p.stdout.read(4096), bytes(4096))
            out, err = p.communicate(timeout=6)
            self.assertEqual((len(out), err, p.returncode), (4096, b"", 0))

    def test_command_is_group_leader(self):
        script = "trap 'printf handled' TERM; kill -TERM -- -$$; printf done"
        with self.shell(script, start_new_session=True, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=5), (b"handleddone", b""))
            self.assertEqual(p.returncode, 0)

    def test_exit_trap_cleans_own_group(self):
        script = "trap 'trap - TERM; kill -- -$$' EXIT; sleep .1 & printf x"
        with self.shell(script, start_new_session=True, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=6), (b"x", b""))
            self.assertEqual(p.returncode, -signal.SIGTERM)

    def test_group_signal_once(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            # One response per signal. A duplicated signal leaves extra bytes at EOF.
            script = ("exec python3 -c 'import os, signal; "
                      f'signal.signal({int(sig)}, lambda *_: os.write(1, b"s")); '
                      'os.write(1, b"x"); os.read(0, 1)\'')
            with self.subTest(sig=sig), self.shell(script, start_new_session=True, stdin=sp.PIPE,
                                                    stdout=sp.PIPE, stderr=sp.PIPE, bufsize=0) as p:
                try:
                    self.assertTrue(select.select([p.stdout], [], [], 3)[0])
                    self.assertEqual(p.stdout.read(1), b"x")
                    for _ in range(5):
                        os.killpg(p.pid, sig)
                        self.assertTrue(select.select([p.stdout], [], [], 3)[0])
                        self.assertEqual(p.stdout.read(1), b"s")
                    self.assertEqual(p.communicate(b"q", timeout=5), (b"", b""))
                    self.assertEqual(p.returncode, 0)
                finally:
                    if p.poll() is None:
                        os.killpg(p.pid, signal.SIGKILL)

    def test_group_kill_releases_grandchild(self):
        # The child holds a separate fd so tap shutdown cannot masquerade as exit.
        read, write = os.pipe()
        self.addCleanup(os.close, read)
        script = f"(printf x >&{write}; read -r line) <&0 & wait"
        with self.shell(script, pass_fds=(write,), start_new_session=True,
                        stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            os.close(write)
            try:
                self.assertTrue(select.select([read], [], [], 3)[0])
                self.assertEqual(os.read(read, 1), b"x")
                os.killpg(p.pid, signal.SIGKILL)
                self.assertEqual(p.wait(3), -signal.SIGKILL)
                self.assertTrue(select.select([read], [], [], 3)[0])
                self.assertEqual(os.read(read, 1), b"")
            finally:
                p.stdin.close()

    def test_provider_cleanup_after_command_exit(self):
        # A pidfd pins the original provider group even after Popen reaps its leader.
        for sig, redirect, draining in (
            (signal.SIGTERM, True, False), (signal.SIGKILL, True, False),
            (signal.SIGTERM, False, False), (signal.SIGKILL, False, False),
            (signal.SIGTERM, False, True), (signal.SIGKILL, False, True),
        ):
            with self.subTest(sig=sig, redirect=redirect, draining=draining):
                self.check_provider_cleanup(sig, redirect, draining)

    def check_provider_cleanup(self, sig, redirect, draining):
        read, release = os.pipe()
        notice, write = os.pipe()
        script = (f"cat <&{read}" + (" >/dev/null 2>&1" if redirect else "")
                  + f' & echo "$$ $!" >&{write}; read -r go')
        with self.shell(script, pass_fds=(read, write), stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE,
                        start_new_session=True) as p:
            os.close(read)
            os.close(write)
            handles = []
            try:
                self.assertTrue(select.select([notice], [], [], 6)[0])
                command, child = map(int, os.read(notice, 64).split())
                for pid in (p.pid, command, child):
                    handles.append(os.pidfd_open(pid))
                owner, leader, background = handles
                p.stdin.write(b"go\n")
                p.stdin.flush()
                # POLLHUP requires reaping, beyond the initial exit notification.
                reaped = select.poll()
                reaped.register(leader, select.POLLHUP)
                self.assertIn((leader, select.POLLHUP), reaped.poll(6000))
                if not draining:
                    self.assertEqual(p.wait(6), 0)
                self.assertFalse(select.select([background], [], [], 0)[0])
                signal.pidfd_send_signal(owner, sig, None, 4)  # PIDFD_SIGNAL_PROCESS_GROUP
                self.assertTrue(select.select([background], [], [], 3)[0])
            finally:
                os.close(release)
                os.close(notice)
                for fd in handles:
                    os.close(fd)
                p.communicate(timeout=6)

    def test_cancel_during_tap_start(self):
        tap = self.root / "capture.py"
        tap.write_text("import os, signal, sys\nif sys.argv[1] == 'stdout':\n"
                       "    os.write(1, b'x')\n    signal.pause()\n" + tap.read_text())
        with self.shell("touch ran", stdout=sp.PIPE, stderr=sp.PIPE) as p:
            try:
                self.assertTrue(select.select([p.stdout], [], [], 6)[0])
                self.assertEqual(p.stdout.read(1), b"x")
                p.terminate()
                self.assertEqual(p.wait(5), -signal.SIGTERM)
                self.assertFalse((self.root / "ran").exists())
            finally:
                if p.poll() is None:
                    p.kill()

    def test_slow_tap_start_precedes_command(self):
        # Simulate both interpreters starting later than the old drain timeout.
        tap = self.root / "capture.py"
        tap.write_text("import time\ntime.sleep(4.2)\n" + tap.read_text())
        with self.shell("printf out; printf err >&2", stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=12), (b"out", b"err"))
            self.assertEqual(p.returncode, 0)

    def test_foreground_terminal(self):
        import fcntl
        import termios

        master, slave = os.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)

        def controlling_terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        script = 'read -r line; [[ -t 1 && ! -t 2 ]] && printf "%s" "$line" >&2'
        with self.shell(script, stdin=slave, stdout=slave, stderr=sp.PIPE, preexec_fn=controlling_terminal) as p:
            os.write(master, b"key\n")
            try:
                self.assertEqual(p.communicate(timeout=5), (None, b"key"))
            finally:
                if p.poll() is None:
                    p.kill()

    def test_shared_description_preserves_order(self):
        with tempfile.TemporaryFile() as out:
            script = "for i in {1..100}; do printf O; printf E >&2; done"
            with self.shell(script, provider="claude", wrapper=True, stdout=out, stderr=out) as p:
                self.assertEqual(p.wait(5), 0)
                self.assertEqual(os.pread(out.fileno(), 201, 0), b"OE" * 100)

        path = self.root / "same-inode"
        with path.open("wb") as out, path.open("r+b") as err:
            err.seek(4)
            with self.shell("printf out; printf err >&2", stdout=out, stderr=err) as p:
                self.assertEqual(p.wait(5), 0)
                self.assertEqual(path.read_bytes(), b"out\0err")

    def test_failed_delivery(self):
        with open("/dev/full", "wb") as full:
            for ending, status in (("exit 0", 125), ("exit 27", 27), ("kill -TERM $$", -signal.SIGTERM)):
                with self.subTest(ending=ending), self.shell(
                        f"printf x; printf err >&2; {ending}", stdout=full, stderr=sp.PIPE) as p:
                    _, err = p.communicate(timeout=6)
                    self.assertTrue(err.startswith(b"err"))
                    self.assertIn(b"delivery incomplete", err)
                    self.assertEqual(p.returncode, status)
        (self.root / "capture.py").unlink()
        with self.shell("touch ran; printf x; exit 0", stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertIn(b"not run", p.communicate(timeout=6)[1])
            self.assertEqual(p.returncode, 125)
            self.assertFalse((self.root / "ran").exists())

    def test_stalled_tap(self):
        tap = self.root / "capture.py"
        # Stall after readiness so this still exercises the post-exit deadline.
        tap.write_text(tap.read_text().replace(
            "    remaining = deadline = None",
            "    if sys.argv[1] == 'stderr':\n        import signal\n        os.kill(os.getpid(), signal.SIGSTOP)\n"
            "    remaining = deadline = None", 1))
        with self.shell("printf ok; printf lost >&2", stdout=sp.PIPE, stderr=sp.PIPE, start_new_session=True) as p:
            group = os.pidfd_open(p.pid)
            try:
                self.assertEqual(p.wait(12), 125)
                out, err = p.communicate(timeout=2)
                self.assertEqual(out, b"ok")
                self.assertIn(b"exited 0", err)
                self.assertIn(b"delivery incomplete", err)
            except sp.TimeoutExpired:
                signal.pidfd_send_signal(group, signal.SIGKILL, None, 4)
                raise
            finally:
                os.close(group)

    def test_stalled_log_does_not_block_delivery(self):
        tap = self.root / "capture.py"
        tap.write_text(tap.read_text().replace(
            "def connect(path):", "def connect(path):\n    import threading\n    threading.Event().wait()"))
        with self.shell("head -c 1048576 /dev/zero; printf end >&2", stdout=sp.PIPE, stderr=sp.PIPE,
                        start_new_session=True) as p:
            try:
                out, err = p.communicate(timeout=5)
            except sp.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL)
                raise
            self.assertEqual(p.returncode, 0)
            self.assertEqual(len(out), 1048576)
            self.assertEqual(err, b"end")

    def test_claude_deadline_tracks_exec(self):
        # A FIFO stands in for cgroup.kill. The command can finish only when
        # the real deadline watcher writes to this job's synthetic control file.
        entry = self.root / "entry.sh"
        entry.write_text(entry.read_text().replace('touch "$dir/cgroup.kill"', 'mkfifo "$dir/cgroup.kill"'))
        script = ('/usr/bin/setsid -f /usr/bin/python3 -I ./deadline.py "$BASHPID" 25 </dev/null >/dev/null\n'
                  'exec cat */job.*/cgroup.kill')
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            with self.shell(script, provider="claude", wrapper=True, stdout=out, stderr=err) as p:
                try:
                    self.assertEqual(p.wait(5), 0)
                finally:
                    if p.poll() is None:
                        p.kill()
                self.assertEqual(os.pread(out.fileno(), 8, 0), b"1")
                self.assertIn(b"Bash exceeded 25 ms", os.pread(err.fileno(), 1024, 0))

    def test_full_consumer_pipe(self):
        # The command fits in the internal pipe. The consumer waits before reading.
        with self.shell("head -c 8192 /dev/zero", stdout=sp.PIPE, stderr=sp.PIPE, pipesize=4096) as p:
            try:
                self.assertEqual(p.wait(5), 125)
            finally:
                out, err = p.communicate(timeout=5)
            self.assertEqual(out, bytes(4096))
            self.assertIn(b"exited 0", err)
            self.assertIn(b"incomplete", err)
        with sqlite3.connect(self.db) as db:
            self.assertGreater(db.execute("SELECT dropped FROM jobs").fetchone()[0], 0)

    def test_forward_signal(self):
        with self.shell('trap "printf handled; exit 23" TERM; printf x; read input',
                        stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            try:
                self.assertTrue(select.select([p.stdout], [], [], 5)[0])
                self.assertEqual(p.stdout.read(1), b"x")
                p.terminate()
                self.assertEqual(p.wait(5), 23)
            finally:
                out, err = p.communicate(timeout=5)
            self.assertEqual((out, err), (b"handled", b""))

    def test_signal(self):
        with self.shell("kill -TERM $$", stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(timeout=5), (b"", b""))
            self.assertEqual(p.returncode, -signal.SIGTERM)
