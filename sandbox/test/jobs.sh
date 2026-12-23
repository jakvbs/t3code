#!/bin/bash
# Run as the unprivileged user on a synthetic machine with /opt/t3/jobs installed.
# No provider account, network access or interactive input is needed.
set -euo pipefail
test -x /opt/t3/jobs/scope.sh
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
cd "$dir"
unit="t3code-codex-owner$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')-12345678.scope"
cat > driver.py <<'PY'
import os
import sqlite3
import subprocess
from pathlib import Path

output = Path(os.environ["T3_JOB_DB"])
assert output == Path("/run/t3-output/job-output.sqlite")

def command(marker, script, **kwargs):
    env = dict(os.environ, CODEX_TOOL_CALL_ID=marker)
    return subprocess.run(["/bin/bash", "-c", script], env=env, capture_output=True, timeout=8, **kwargs)

# With no explicit PID, Bash's wait must not block on its own output pipes.
p = command("a", "cat; printf '\\n' >&2; wait; exit 17", input=b"exact\xff\0data")
assert (p.stdout, p.stderr, p.returncode) == (b"exact\xff\0data", b"\n", 17)
p = command("b", "printf '\\342'; sleep .1; printf '\\202\\254'")
assert p.stdout == "€".encode()
p = command("huge", "head -c 524288 /dev/zero; printf marker")
assert p.stdout == bytes(524288) + b"marker"
p = command("empty", ":")
assert not p.stdout and not p.stderr
assert output.stat().st_mode & 0o077 == 0
with sqlite3.connect(output) as db:
    def saved(call, stream):
        return b"".join(row[0] for row in db.execute(
            "SELECT body FROM chunks c JOIN jobs j ON c.job=j.id WHERE call_id=? AND stream=? ORDER BY seq", (call,stream)))
    assert saved("a", "stdout") == b"exact\xef\xbf\xbd\0data"
    assert saved("a", "stderr") == b"\n"
    assert saved("b", "stdout") == "€".encode()
    large = saved("huge", "stdout")
    assert 0 < len(large) <= 131072 and large.endswith(b"marker")
    assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    assert db.execute("SELECT COUNT(DISTINCT id) FROM jobs").fetchone()[0] == 4
    assert db.execute("SELECT SUM(dropped) FROM jobs").fetchone()[0] == 0
os.environ["T3_JOB_DB"] = "/no-such-directory/out"
p = command("no-log", "echo forwarded")
assert (p.stdout,p.returncode) == (b"forwarded\n",0)
print("Job output passed: wait, stdin, exit code, binary data, UTF-8, stderr, retention, private permissions and failed logging")
PY
cd "$HOME"
systemd-run --user --scope --quiet --collect --unit="$unit" -p Delegate=yes \
  --slice=app-t3code-agents-abcde1234567.slice \
  /opt/t3/jobs/scope.sh codex /usr/bin/python3 -I - < "$dir/driver.py"
