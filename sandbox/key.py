"""Supply a single installed key to the T3 service or a host-launched administrative T3 CLI."""
from pathlib import Path
import socket
import struct
import subprocess

KEYS = {b"server-signing-key", b"asset-access-signing-key", b"mcp-oauth-signing-key"}
GROUP = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/t3-work.service"


def serve(conn):
    pid, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != 1000:
        return
    proc = Path("/proc") / str(pid)
    if not (proc / "exe").samefile("/usr/local/bin/node"):
        return
    argv = (proc / "cmdline").read_bytes().split(b"\0")
    if len(argv) < 5 or argv[1] != b"/opt/t3/current/bin.mjs":
        return
    group = (proc / "cgroup").read_text().strip()
    if group == GROUP:
        main = subprocess.check_output([
            "/usr/bin/systemctl", "--user", "--machine=jakub@.host",
            "show", "t3-work.service", "-p", "MainPID", "--value",
        ], stdin=subprocess.DEVNULL, timeout=3).strip()
        if main != str(pid).encode() or argv[2:4] != [b"serve", b"--base-dir"]:
            return
    elif group == "0::/.lxc":
        # Root-owned OrbStack ingress. Agents in systemd scopes cannot enter this group.
        if argv[2] not in (b"auth", b"pair", b"thread", b"browser", b"usage", b"project", b"environment"):
            return
    else:
        return
    if argv.count(b"--base-dir") != 1:
        return
    home = argv[argv.index(b"--base-dir") + 1]
    profile = {b"/Users/jakub/.t3-check": "check", b"/Users/jakub/.t3-fork": "live"}.get(home)
    if not profile:
        return
    conn.settimeout(1)
    name = conn.makefile("rb").readline(64).rstrip(b"\n")
    if name not in KEYS:
        return
    path = Path("/etc/t3-keys") / profile / (name.decode("ascii") + ".bin")
    if path.stat().st_uid or path.stat().st_mode & 0o077:
        return
    key = path.read_bytes()
    if len(key) == 32:
        conn.sendall(key)


with socket.socket(fileno=0) as client:
    try:
        serve(client)
    except (OSError, IndexError, subprocess.SubprocessError):
        pass
