#!/bin/bash
# Build the immutable lower layer in a staging directory. Never refresh a mounted image.
set -euo pipefail
umask 077
[[ $(id -u) == 1000 && $HOME == /Users/jakub && ! -e /mnt/mac ]]
history_script=$(cd "$(dirname "$0")" && pwd)/history.py
cd "$HOME"
stage=${2:?use the uncommitted staging directory}
[[ $stage =~ ^/var/lib/t3-seed\.[A-Za-z0-9]{8}$ ]]
[[ $(stat -c '%u:%a:%F' "$stage") == '0:711:directory' ]]
dest=$stage/home
[[ $(stat -c '%u:%a:%F' "$dest") == '1000:700:directory' ]]
shopt -s nullglob
# Include the Linux packages and the actual project checkouts. Exclude catalog
# placeholders, test profiles, bridge keys, server database and scratch state.
projects=(.repos/{dotfiles,legible,legible-studio-behaviors,legible-worktrees,t3code}
          .t3-fork/worktrees skinbase-monorepo
          .local/share/legible/*/{checkout,validation} .local/share/legible/webshare-coordinator.*)
accounts=(.codex .claude .claude.json .gemini .t3-fork/userdata/providers)
tools=(.bashrc .profile .agents .legible .gitconfig .config/{git,opencode}
       .local/bin .bun .cargo .rustup .local/{share,state}/{pnpm,opencode}
       .cache/{ms-playwright,pnpm,opencode} .local/share/legible/session-search)
copy() {
  local files=() item
  for item in "$@"; do
    if [[ -e $item || -L $item ]]; then files+=("$item"); fi
  done
  if (( ${#files[@]} )); then
    if [[ $action == create ]]; then
      cp -a --reflink=always --parents -- "${files[@]}" "$dest/"
    else
      # Only a yet-unpublished copy can be refreshed. Never reflect a removal
      # in a live workspace, the appliance's home, or the source on the Mac.
      rsync -aR --delete -- "${files[@]}" "$dest/"
    fi
  fi
}
action=${1:?create, projects, accounts or summaries}
case "$action" in
  create)
    [[ -z $(ls -A "$dest") ]]
    copy "${projects[@]}" "${tools[@]}" "${accounts[@]}"
    mkdir -p "$dest"/{.repos,.t3-fork/userdata,.local/share/legible}
    ln -s /run/t3-attachments "$dest/.t3-fork/userdata/attachments"
    ;;
  projects) copy "${projects[@]}";;
  accounts) copy "${accounts[@]}";;
  summaries) ;;
  *) exit 2;;
esac
test ! -e "$dest/.t3-fork/userdata/statev2.sqlite"
test ! -e "$dest/.t3-fork/userdata/secrets"
test ! -e "$dest/.ssh"
test -L "$dest/.t3-fork/userdata/attachments"
test -d "$dest/.repos"
case "$action" in
  create|accounts) python3 -I "$history_script" stage "$stage";;
  summaries) python3 -I "$history_script" summaries "$stage";;
esac
chmod 700 "$dest"
