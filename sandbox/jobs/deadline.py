"""A tool timeout bounds its Bash job even after the SDK moves the command to the background."""
import os
from pathlib import Path
import select
import sys
import time

group = Path("/proc/self/cgroup").read_text().strip()
leader = int(sys.argv[1])
limit = max(1, min(int(sys.argv[2]), 3600000))
if "/t3code-claude-owner" not in group or "/job." not in group:
    raise SystemExit("Expected an owned Claude command")
try:
    fd = os.pidfd_open(leader)
    if Path(f"/proc/{leader}/cgroup").read_text().strip() != group:
        raise SystemExit("Bash left its original command")
except (FileNotFoundError, ProcessLookupError):
    raise SystemExit(0)

poll = select.poll()
poll.register(fd, select.POLLIN)
if not poll.poll(limit):
    name = "/sys/fs/cgroup" + group.removeprefix("0::")
    with open(name + "/cgroup.kill", "w") as kill:
        try:
            os.write(2, f"T3: Bash exceeded {limit} ms. Stopping this job.\n".encode())
            time.sleep(.05)
        finally:
            if not poll.poll(0):
                kill.write("1")
