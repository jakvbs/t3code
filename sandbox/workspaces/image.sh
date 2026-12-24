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
# Only the workstation's primary checkouts need preinstalled dependencies.
# Other projects arrive on demand.
projects=(.repos/{dotfiles,legible,t3code} skinbase-monorepo)
accounts=(.claude.json .gemini .t3-fork/userdata/providers)
tools=(.bashrc .profile .zshenv .agents .legible .gitconfig .config/{git,opencode,zsh,starship.toml}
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
      # in a live workspace, the workstation's home.
      rsync -aR --delete -- "${files[@]}" "$dest/"
    fi
  fi
}
copy_accounts() {
  local login profile
  for login in .codex/auth.json .claude/.credentials.json; do
    profile=${login%/*}
    [[ ! -L $profile && ! -L $dest/$profile ]]
    if [[ -d $profile ]]; then
      rsync -a --delete --delete-excluded --exclude="/${login##*/}" -- "$profile/" "$dest/$profile/"
    else
      # An absent source profile cannot trigger rsync's deletion of a staged login.
      rm -f -- "$dest/$login"
    fi
  done
  copy "${accounts[@]}"
}
action=${1:?create, projects, accounts or summaries}
case "$action" in
  create)
    [[ -z $(ls -A "$dest") ]]
    copy "${projects[@]}" "${tools[@]}"
    copy_accounts
    mkdir -p "$dest"/{.repos,.t3-fork/userdata,.local/share/legible}
    ln -s /run/t3-attachments "$dest/.t3-fork/userdata/attachments"
    ;;
  projects) copy "${projects[@]}";;
  accounts) copy_accounts;;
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
