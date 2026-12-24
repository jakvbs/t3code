"""One private preview watch or HTTP connection over OrbStack stdio."""
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import sys

CONTROL = "/run/t3-workspaces/control.sock"


def target(owner, port):
    with socket.socket(socket.AF_UNIX) as control:
        control.settimeout(4)
        control.connect(CONTROL)
        control.sendall(json.dumps({"op": "ports", "owner": owner}).encode() + b"\n")
        with control.makefile("rb") as stream:
            reply = json.loads(stream.readline(65536))
    if "error" in reply:
        raise ValueError()
    row, = (row for row in reply["ports"] if type(row["port"]) is int and row["port"] == port)
    pid, forward = row["pid"], row["forwardPort"]
    if type(pid) is not int or pid < 1 or type(forward) is not int or not 1 <= forward <= 65535:
        raise ValueError()
    return pid, forward


def listener(pid, port):
    # The manager authenticates the scope. Pin its listening socket too, even
    # when the same process closes it and binds another app on the same port.
    proc = Path("/proc") / str(pid)
    # Match the forwarder's IPv4-first loopback selection. An ambiguous
    # listener or a socket outside the reported PID must fail closed.
    inodes = set()
    for name, hosts in (("tcp", ("0100007F", "00000000")),
                        ("tcp6", ("0"*32, "0"*24+"01000000", "0"*16+"FFFF00000100007F"))):
        with (proc / "net" / name).open() as table:
            next(table)
            for line in table:
                row = line.split()
                host, number = row[1].split(":")
                if row[3] == "0A" and host in hosts and int(number, 16) == port:
                    inodes.add(row[9])
        if inodes:
            break
    inode, = inodes
    for fd in (proc / "fd").iterdir():
        try:
            if os.readlink(fd) == f"socket:[{inode}]":
                return fd, inode
        except FileNotFoundError:
            continue
    raise ValueError()


def probe(sock, port):
    sock.sendall(f"HEAD / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n".encode())
    with sock.makefile("rb") as stream:
        if not re.fullmatch(rb"HTTP/1\.[01] [1-5][0-9]{2}(?: .*)?\r\n", stream.readline(4096)):
            raise ValueError()


def watch(pid, fd, link, pin):
    process = os.pidfd_open(pid)
    try:
        signal.alarm(0)
        print(pin, flush=True)
        while os.readlink(fd) == link:
            if select.select([0, process], [], [], 2)[0]:
                return
    finally:
        os.close(process)


def relay(sock):
    # At most one chunk in flight per direction, including for a stalled peer.
    sock.setblocking(False)
    os.set_blocking(1, False)
    outbound = inbound = b""
    while True:
        reads = ([] if outbound else [0]) + ([] if inbound else [sock])
        writes = ([sock] if outbound else []) + ([1] if inbound else [])
        ready, writable, _ = select.select(reads, writes, [], 300)
        if not ready and not writable:
            return
        if 0 in ready:
            outbound = os.read(0, 65536)
            if not outbound:
                return
        if sock in ready:
            inbound = sock.recv(65536)
            if not inbound:
                return
        if sock in writable:
            outbound = outbound[sock.send(outbound):]
        if 1 in writable:
            inbound = inbound[os.write(1, inbound):]


def main(owner, port):
    if (not re.fullmatch("[a-f0-9]{32}", owner) or not 1 <= port <= 65535
            or port in (5737, 19814, 19824)):
        raise ValueError()
    signal.alarm(10)
    # Unbuffered so the first bytes of the HTTP request stay available to relay().
    command = sys.stdin.buffer.raw.readline(128).decode("ascii")
    pid, forward = target(owner, port)
    fd, inode = listener(pid, port)
    link = f"socket:[{inode}]"
    pin = f"{pid}:{forward}:{inode}"
    if command not in ("watch\n", pin + "\n"):
        raise ValueError()
    # Only the manager's ephemeral forward is reachable on appliance loopback.
    # Check again after connecting, before writing any application bytes.
    with socket.create_connection(("127.0.0.1", forward), timeout=5) as sock:
        if target(owner, port) != (pid, forward) or os.readlink(fd) != link:
            raise ValueError()
        if command == "watch\n":
            probe(sock, port)
        else:
            signal.alarm(0)
            return relay(sock)
    watch(pid, fd, link, pin)


if __name__ == "__main__":
    try:
        owner, port = sys.argv[1:]
        main(owner, int(port))
    except (OSError, ValueError, TypeError, KeyError, IndexError, StopIteration):
        sys.exit(1)
