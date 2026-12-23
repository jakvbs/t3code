"""Sample the bridge continuously inside an actual provider command."""
from pathlib import Path
import subprocess
import sys
import time
import json

role = sys.argv[1]
assert role in ("A", "B")
trace = Path(role + ".log")
stop = Path(role + ".end")
deadline = time.monotonic() + 180
prior = None
with trace.open("w") as out:
    while time.monotonic() < deadline and not stop.exists():
        def call(*args):
            p = subprocess.run(["host", *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=6)
            return [p.returncode, (p.stdout + p.stderr).decode().strip()[:130]]
        sample = dict(status=call("status"), execution=call("exec", "--", "/usr/bin/uname", "-s"))
        if sample != prior:
            print(json.dumps({"at":time.time(),**sample}),file=out,flush=True)
            prior = sample
        time.sleep(0.35)
print("Trial completed")
