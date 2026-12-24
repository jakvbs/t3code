#!/bin/bash
# Provision a new, empty workstation. Never repurpose an existing machine or route traffic here.
set -euo pipefail
cd "$(dirname "$0")"
get(){ jq -er "$1" profile.json; }
sha=$(get .bundleSha256)
bundle=${1:-"$HOME/.t3-fork/caches/sandbox/runtime-${sha:0:8}.tar.zst"}
test "$(shasum -a 256 "$bundle" | cut -d' ' -f1)" = "$sha"
name=$(get .name)
if orb info -f json "$name" >/dev/null 2>&1; then
  echo "Machine $name already exists. Refusing to replace it." >&2
  exit 1
fi
orb create --isolated --isolate-network --user t3admin --arch "$(get .arch)" \
  --cpus "$(get .resources.cores)" --memory "$(get .resources.memoryMiB)" --disk "$(get .resources.diskGiB)G" \
  "$(get .image)" "$name"
id=$(orb info -f json "$name" | jq -er '.record | select(.config.isolated and .config.isolate_network and (.config.forward_ssh_agent | not)) | .id')
root(){ orb run -m "$id" -u root -w / "$@"; }
user(){ orb run -m "$id" -u jakub -w /Users/jakub "$@"; }
root mkdir -p /opt/t3
/usr/bin/tar --no-xattrs --no-mac-metadata -cf - packages.txt profile.json host browse relay.py key.py jobs workspaces t3-workspaces.service t3-keys.socket t3-keys@.service t3-work.nft user-service.conf user-manager.conf t3-work.service |
  root tar --no-same-owner -xf - -C /opt/t3
root bash -se < bootstrap.sh
root tar --zstd -xf - -C / < "$bundle"
# The toolchain can contain an older browse wrapper.
root install -m 755 /opt/t3/host /opt/t3/browse /usr/local/bin/
root chmod -R a+rX /opt/t3
root systemctl daemon-reload
root systemctl enable --now nftables t3-keys.socket t3-workspaces.service
root systemctl restart user@1000.service
user rustup set profile minimal
user rustup default "$(get .runtime.rust)"
user node /opt/t3/node_modules/playwright-core/cli.js install chromium
for cli in node bun npm pnpm codex claude agy pi opencode fx;do
  user "$cli" --version | grep -F "$(get ".runtime.$cli // .providers.$cli")"
done
printf 'Created %s. Verify this machine ID before enrollment: %s\n' "$name" "$id"
