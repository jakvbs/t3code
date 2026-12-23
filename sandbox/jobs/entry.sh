# shellcheck shell=bash
# Source from a non-interactive Bash. Check membership on every launch, including shell snapshots.
t3_enter_job() {
  # The initial provider may be a Bash script or an exec wrapper. It stays in runtime.
  [[ "$BASHPID" != "${T3_PROVIDER_PID:-}" ]] || return 0
  local line base tag dir leader
  read -r line < /proc/self/cgroup || return 1
  base=/sys/fs/cgroup${line#0::}
  [[ ${base##*/} == runtime ]] || return 0
  base=${base%/runtime}
  [[ ${base##*/} =~ ^t3code-(codex|pi|claude|acp|opencode)-owner[0-9a-f]{32}-[0-9a-f]{8}\.scope$ ]] || return 0
  case "${base##*/}" in
    t3code-codex-*) tag=${CODEX_TOOL_CALL_ID:-}; [[ -n "$tag" ]] || return 0 ;;
    # Claude's internal probes (including the environment dump) use RPC sockets.
    # Only the session's tool shell is connected to its command output file.
    t3code-claude-*)
      [[ -n "${CLAUDE_CODE_SESSION_ID:-}" && -f /proc/self/fd/1 && -f /proc/self/fd/2 ]] || return 0
      # Only the SDK's command shell inherits this open socket. Closing the
      # provider's own stdin would also close the SDK protocol. Bash installs
      # redirections, here-docs and pipeline fds after this startup hook.
      if [[ ! -t 0 && -S /proc/self/fd/0 ]]; then exec </dev/null; fi
      tag=_ ;;
    # Ignore provider support scripts launched by shebang, such as a Git wrapper.
    # A user script started by an instrumented command already belongs to that job.
    *) [[ -n "${BASH_EXECUTION_STRING:-}" || "${BASH_SOURCE[2]:-}" == /opt/t3/jobs/bash ]] || return 0
      # Only the SDK's command shell inherits this open socket. Closing the
      # provider's own stdin would also close the SDK protocol. Bash installs
      # redirections, here-docs and pipeline fds after this startup hook.
      if [[ ! -t 0 && -S /proc/self/fd/0 ]]; then exec </dev/null; fi
      tag=_ ;;
  esac
  [[ "$tag" =~ ^[a-zA-Z0-9_:.-]{1,140}$ ]] || tag=_
  dir=$(mktemp -d "$base/job.$tag.XXXXXXXXXXXX") || return 1
  echo "$BASHPID" > "$dir/cgroup.procs" || return 1
  leader=$BASHPID
  # The taps stay in this cgroup. Fork so a plain "wait" never waits on its own output.
  # Preserve real TTYs, including prompts, line discipline, colour and window resizing.
  [[ -t 1 ]] || exec > >(/usr/bin/setsid -f /usr/bin/python3 -I /opt/t3/jobs/capture.py stdout "$leader")
  [[ -t 2 ]] || exec 2> >(/usr/bin/setsid -f /usr/bin/python3 -I /opt/t3/jobs/capture.py stderr "$leader" >&2)
}
t3_enter_job || exit 125
unset -f t3_enter_job
