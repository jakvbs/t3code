#!/bin/bash
# Only stage code into the pinned, isolated machine. Switching 'current' is a separate, idle-only operation.
set -euo pipefail
cd "$(dirname "$0")/.."
id=${1:?expected OrbStack machine id}
test -s apps/server/dist/bin.mjs && test -s apps/web/dist/index.html
orb info -f json "$id" | jq -e --arg id "$id" --slurpfile p sandbox/profile.json '
 .record | .id==$id and .name==$p[0].name and .config.isolated and .config.isolate_network and (.config.forward_ssh_agent|not)' >/dev/null
root(){ orb run -m "$id" -u root -w / "$@"; }
root test -e /etc/t3-work
new=$(root mktemp -d /opt/t3/release.XXXXXXXX)
root mkdir "$new/client"
/usr/bin/tar --no-xattrs --no-mac-metadata -C apps/server/dist -cf - --exclude='*.map' --exclude=client . | root tar --no-same-owner -xf - -C "$new"
/usr/bin/tar --no-xattrs --no-mac-metadata -C apps/web/dist -cf - --exclude='*.map' . | root tar --no-same-owner -xf - -C "$new/client"
root ln -s /opt/t3/platform/resource-monitor "$new/resource-monitor"
root chmod -R a+rX "$new"
root test -s "$new/client/index.html"
root test -s "$new/bin.mjs"
printf '%s\n' "$new"
