"""Run as root only on an enrolled scratch profile. Uses real scopes and mount namespaces."""
import concurrent.futures
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess as sp
import time

def rpc(op, **payload):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(12)
        sock.connect("/run/t3-workspaces/control.sock")
        sock.sendall(json.dumps({"op": op, **payload}).encode() + b"\n")
        return json.loads(sock.makefile().readline())


def session(owner, cmd, **kwargs):
    env = dict(HOME="/Users/jakub", USER="jakub", XDG_RUNTIME_DIR="/run/user/1000",
               PATH="/usr/local/bin:/usr/bin:/bin", LANG="C.UTF-8")
    return sp.Popen(["setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "systemd-run",
                     "--user", "--scope", "--quiet", "--collect", "--property=Delegate=yes",
                     "--slice=app-t3code-agents-abcde1234567.slice",
                     f"--unit=t3code-terminal-owner{owner}-{secrets.token_hex(4)}.scope",
                     "--working-directory=/Users/jakub", "--", "/usr/bin/python3", "-I",
                     "/opt/t3/workspaces/enter.py", "/bin/bash", "-ec", cmd],
                    env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True, **kwargs)


def run(owner, cmd):
    p = session(owner, cmd)
    out = p.communicate(timeout=18)[0].strip()
    assert p.returncode == 0, (cmd, p.returncode)
    return out


def test_transfer():
    parent, old, a, b = [secrets.token_hex(16) for _ in range(4)]
    run(parent, "echo original > dirty; mkdir nested; echo nested > nested/new; chmod 755 nested/new")
    row = rpc("prepare", owner=old, parent=parent)
    assert row["parent"] == parent
    assert run(old, "cat dirty; test -x nested/new; echo child > dirty; echo keep >/var/lib/t3-data/handoff") == "original"
    assert run(parent, "cat dirty") == "original"
    assert "error" in rpc("prepare", owner=a, parent=b, predecessor=old, revision=a)
    assert "error" in rpc("prepare", owner=a, parent=parent, predecessor=old)
    p = session(old, "echo started; sleep 1")
    assert p.stdout.readline() == "started\n"
    assert "error" in rpc("prepare", owner=a, parent=parent, predecessor=old, revision=a)
    assert p.wait(timeout=3) == 0
    def acquire(new):
        return rpc("prepare", owner=new, parent=parent, predecessor=old, revision=new)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        results = list(pool.map(acquire, [a, b]))
    assert sum("error" not in r for r in results) == 1, results
    new = next(r["owner"] for r in results if "error" not in r)
    assert acquire(new)["id"] == row["id"]
    assert run(new, "cat dirty /var/lib/t3-data/handoff") == "child\nkeep"
    assert (Path("/run/t3-workspaces") / new / "data/handoff").read_text().strip() == "keep"
    assert not (Path("/run/t3-workspaces") / old / "data").exists()
    assert "error" in rpc("prepare", owner=old)
    assert session(old, "echo wrong > dirty",stderr=sp.DEVNULL).wait(timeout=8) != 0
    assert run(new, "cat dirty") == "child"
    assert not (Path("/run/t3-workspaces") / old / "home").exists(), "old alias can still read the successor"
    print("Private snapshot, live-owner refusal, two claimants, exactly one successor, idle retry, retired owner denied")


def test_pressure_and_offline():
    active, first, second = [secrets.token_hex(16) for _ in range(3)]
    p = session(active, "echo ready; sleep 20")
    assert p.stdout.readline() == "ready\n"
    agents = Path("/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/"
                  "app-t3code.slice/app-t3code-agents.slice")
    high = agents / "memory.high"
    original = high.read_text()
    assert int((agents / "memory.current").read_text()) < 128 * 1024**2
    waiting = []
    try:
        # Simulate the last 256 MiB of headroom without filling the machine.
        high.write_text(str(256 * 1024**2))
        for i, owner in enumerate([first, second]):
            waiting.append(session(owner, "date +%s%N"))
            for _ in range(100):
                if rpc("status")["queued"] == i + 1:
                    break
                time.sleep(.02)
            assert rpc("status")["queued"] == i + 1
        assert run(active, "echo accessible") == "accessible"
        # A previous scope can still exist, empty, while systemd collects it.
        unit = next(a.removeprefix("--unit=") for a in p.args if a.startswith("--unit="))
        scope = agents / "app-t3code-agents-abcde1234567.slice" / unit
        assert "populated 1" in (scope / "cgroup.events").read_text()
        (scope / "cgroup.kill").write_text("1")
        assert p.wait(timeout=3) != 0
        assert all(w.poll() is None for w in waiting)
    finally:
        high.write_text(original)
    times = [int(w.communicate(timeout=5)[0]) for w in waiting]
    assert times[0] < times[1] and rpc("status")["queued"] == 0
    shared = Path("/var/lib/t3-workspaces/shared")
    if shared.is_dir():
        path = shared / ("test-" + secrets.token_hex(8))
        try:
            path.write_text("readable")
            path.chmod(0o644)
            assert run(first, f"cat {path}") == "readable"
            assert run(second, f"findmnt -no VFS-OPTIONS -T {path}").split(",")[0] == "ro"
            assert session(second, f"echo forbidden >> {path}", stderr=sp.DEVNULL).wait(timeout=8) != 0
            assert path.read_text() == "readable"
        finally:
            path.unlink()
    assert run(first, "t3-env test -- ip -br link | wc -l") == "1"
    assert run(first, "t3-env test --online -- ip -br link | wc -l") == "2"
    assert run(first, "t3-env test -- ip route") == ""
    assert run(first, "t3-env test -- python3 -c 'import socket; s=socket.socket(); s.bind((\"127.0.0.1\",3000)); print(s.getsockname()[1])'") == "3000"
    print("Both sessions queued, existing session available and stopped, FIFO admitted both, offline loopback only")


def test_route():
    sender, receiver = secrets.token_hex(16), secrets.token_hex(16)
    p = session(sender, "exec python3 -u -m http.server 3000 --bind 127.0.0.1", stderr=sp.DEVNULL)
    try:
        assert "3000" in p.stdout.readline()
        cmd = json.loads(run(sender, "t3-env share 3000"))["connect"]
        response = json.loads(run(receiver, cmd))
        assert response["port"] == 3000, response
        assert run(receiver, "curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/") == "200"
        assert session(receiver, cmd, stderr=sp.DEVNULL).wait(timeout=8) != 0
        run(sender, "t3-env revoke 3000")
        assert session(receiver, "curl -fsS http://127.0.0.1:3000/", stderr=sp.DEVNULL).wait(timeout=8) != 0
    finally:
        if p.poll() is None:
            base = Path("/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/"
                        "app-t3code.slice/app-t3code-agents.slice")
            for path in base.glob(f"*.slice/*-owner{sender}-*.scope"):
                (path / "cgroup.kill").write_text("1")
        p.wait(timeout=5)
    print("Port preserved through sharing, single use and immediate revocation checked")


def test_integration():
    parent, worker, stranger = [secrets.token_hex(16) for _ in range(3)]
    run(parent, "git init -qb main task; cd task; echo start > init; git add init; git commit -qm base")
    rpc("prepare", owner=worker, parent=parent, revision=secrets.token_hex(16))
    offer = json.loads(run(worker, """cd task
echo "CREATE TABLE proof(value text); INSERT INTO proof VALUES ('child');" > init.sql
echo change > change
git add init.sql change; git commit -qm child
t3-env publish --base HEAD^"""))
    token = offer["token"]
    target = run(parent, "cd task; echo next > parent; git add parent; git commit -qm parent; git rev-parse HEAD")
    assert target != offer["baseCommit"]

    def reject(owner, cmd, reason):
        p = session(owner, cmd, stderr=sp.PIPE)
        out, err = p.communicate(timeout=20)
        assert p.returncode != 0 and reason in out + err, (cmd, p.returncode, out, err)
        assert target == run(parent, "cd task; test ! -f change; git rev-parse HEAD")

    verify = "cd task; t3-env integrate --migrate init.sql --branch main " + token
    run(stranger, "git init -qb main task; cd task; git commit --allow-empty -qm own")
    reject(stranger, f"cd task; t3-env integrate {token} -- true", "Unknown publication")
    reject(parent, "cd task; t3-env integrate " + token + " -- true", "Supply --migrate")
    reject(parent, verify + " -- /bin/false", "Replaying")
    broken = json.loads(run(worker, """cd task
echo "INVALID SYNTAX;" > init.sql; git add init.sql; git commit -qm broken
t3-env publish --base HEAD~2"""))
    reject(parent, verify.replace(token, broken["token"]) + " -- true", "syntax error")
    rpc("prepare", owner=worker, parent=parent, revision=secrets.token_hex(16))
    reject(parent, verify + " -- true", "Child assignment changed")
    fresh = json.loads(run(worker, """cd task
echo "CREATE TABLE proof(value text); INSERT INTO proof VALUES ('child');" > init.sql
git add init.sql; git commit -qm fix
t3-env publish --base HEAD~3"""))
    proof = run(parent, verify.replace(token, fresh["token"]) +
                """ -- sh -ec 'test "$(psql -Atc "TABLE proof")" = child; test "$(cat parent)" = next'""")
    record = json.loads(proof.splitlines()[-1])
    assert record["applied"] and record["verifiedOn"] == target
    assert record["candidate"] == run(parent, "cd task; test -f change; git rev-parse HEAD")
    assert record["workspaceSnapshot"] == fresh["workspaceSnapshot"]
    print("Blocked wrong parent, missing migration, failed tests, invalid SQL, stale assignment. Fresh replay and PG16 verified.")

if __name__ == "__main__":
    if os.getuid() != 0 or rpc("status")["image"] != "check":
        raise RuntimeError("Scratch profile only")
    test_route()
    test_transfer()
    test_pressure_and_offline()
    test_integration()
