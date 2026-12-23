#!/bin/bash
# Called by T3 inside a delegated scope, before the provider or keepalive can fork.
set -euo pipefail
read -r member < /proc/self/cgroup
root=/sys/fs/cgroup${member#0::}
[[ ${root##*/} =~ ^t3code-(codex|pi|claude|acp|opencode)-owner[0-9a-f]{32}-[0-9a-f]{8}\.scope$ ]]
mkdir "$root/runtime"
echo "$$" > "$root/runtime/cgroup.procs"
read -r available < "$root/cgroup.controllers"
controllers=()
for c in cpu memory io pids; do
  if [[ " $available " == *" $c "* ]]; then controllers+=("+$c"); fi
done
echo "${controllers[*]}" > "$root/cgroup.subtree_control"
[[ -r "$root/runtime/memory.current" && -r "$root/runtime/cpu.stat" ]]
export T3_PROVIDER_PID=$$
export BASH_ENV=/opt/t3/jobs/entry.sh
if [[ "$1" != codex ]]; then
  export SHELL=/opt/t3/jobs/bash
  export PATH=/opt/t3/jobs:"$PATH"
  if [[ "$1" == claude ]]; then
    export CLAUDE_CODE_SHELL="$SHELL"
    export BASH_DEFAULT_TIMEOUT_MS="${BASH_DEFAULT_TIMEOUT_MS:-300000}"
    export BASH_MAX_TIMEOUT_MS="${BASH_MAX_TIMEOUT_MS:-3600000}"
  fi
fi
shift
exec /usr/bin/python3 -I /opt/t3/workspaces/enter.py "$@"
