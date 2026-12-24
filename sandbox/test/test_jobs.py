"""Run real job shells with only the cgroup filesystem and install prefix relocated."""
import os
from pathlib import Path
import select
import signal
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
        for name in ("entry.sh", "bash", "capture.py"):
            script = (JOBS / name).read_text().replace("/opt/t3/jobs", str(self.root))
            script = script.replace("/sys/fs/cgroup", str(self.root)).replace("/proc/self/cgroup", str(self.group))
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
        return sp.Popen([self.root / "bash" if wrapper else "/bin/bash", flags, script, "tool", "arg"],
                        cwd=self.root, env=env, **kwargs)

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
        with self.shell('cat; wait; printf "%s:%s" "$0" "$1" >&2; exec printf end',
                        stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE) as p:
            self.assertEqual(p.communicate(b"a\xff\0" * 100000, timeout=5), (b"a\xff\0" * 100000 + b"end", b"tool:arg"))
            self.assertEqual(p.returncode, 0)
        with sqlite3.connect(self.db) as db:
            def saved(stream):
                return b"".join(row[0] for row in db.execute(
                    "SELECT body FROM chunks WHERE stream=? ORDER BY seq", (stream,)))
            self.assertTrue(saved("stdout").endswith(b"a\xef\xbf\xbd\0end"))
            self.assertEqual(saved("stderr"), b"tool:arg")
            self.assertEqual(db.execute("SELECT dropped FROM jobs").fetchall(), [(0,)])

    def test_inherited_writers(self):
        # The background process waits for the consumer, holding both writers open.
        read, write = os.pipe()
        with self.shell(f"cat <&{read} & printf done; printf err >&2", pass_fds=(read,),
                        stdout=sp.PIPE, stderr=sp.PIPE) as p:
            os.close(read)
            try:
                self.assertEqual(p.communicate(timeout=3), (b"done", b"err"))
            finally:
                os.close(write)
            self.assertEqual(p.returncode, 0)
        with sqlite3.connect(self.db) as db:
            self.assertGreater(db.execute("SELECT dropped FROM jobs").fetchone()[0], 0)

    def test_full_consumer_pipe(self):
        # The command fits in the internal pipe. The consumer waits before reading.
        with self.shell("head -c 8192 /dev/zero", stdout=sp.PIPE, stderr=sp.PIPE, pipesize=4096) as p:
            try:
                self.assertEqual(p.wait(5), 0)
            finally:
                out, err = p.communicate(timeout=5)
            self.assertEqual((out, err), (bytes(4096), b""))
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
