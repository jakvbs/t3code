#!/bin/bash
# Prepare a non-live release. The service follows the current symlink only at launch.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
id=${1:?expected OrbStack machine id}
[[ "$id" =~ ^[A-Z0-9]{26}$ ]]
orb info -f json "$id" | jq -e --arg id "$id" --slurpfile p profile.json '
 .record | .id==$id and .name==$p[0].name and .config.isolated==true and .config.isolate_network==true and .config.forward_ssh_agent==false' >/dev/null
mounts=$(orb config get "machine.$(jq -er .name profile.json).mounts")
test -z "$mounts"
files=(bridge.mjs connection.mjs browse.mjs edge.mjs command.mjs grants.mjs profile.json)
git diff --exit-code HEAD -- "${files[@]}" >/dev/null
git ls-files --error-unmatch "${files[@]}" >/dev/null
base="$HOME/.t3-fork/releases"
mkdir -p "$base"
release="$base/bridge-$(git rev-parse --short=12 HEAD)"
test ! -e "$release"
staged=$(mktemp -d "$base/.bridge.XXXXXXXX")
install -m 400 "${files[@]}" "$staged/"
printf '%s\n' "$id" >"$staged/machine-id"
chmod 400 "$staged/machine-id"
mv "$staged" "$release"
printf '%s\n' "$release"
