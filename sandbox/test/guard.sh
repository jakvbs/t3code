#!/bin/bash
# Even the correct environment variables cannot grant a random shell a T3 server.
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
cd "$dir"
export HOME=$dir T3CODE_OUTER_SANDBOX=t3-work.service T3CODE_JOB_RUNTIME=/opt/t3/jobs
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
if timeout 12s node /opt/t3/current/bin.mjs serve --base-dir "$dir/check" --host 127.0.0.1 --port "$port" --no-browser </dev/null > result 2>&1; then
  echo "Unexpected start outside the service" >&2
  exit 1
fi
grep -q 'T3 requires the isolated t3-work Linux service' result
test ! -s "$dir/check/userdata/statev2.sqlite"
if host exec -- /usr/bin/true </dev/null > result 2>&1; then
  echo "Unexpected host access outside an enrolled session" >&2
  exit 1
else
  test "$?" -eq 126
fi
echo "Unscoped server and host access denied"
