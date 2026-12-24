#!/bin/bash
# Called as root once inside an isolated Ubuntu machine.
set -euo pipefail
test ! -e /mnt/mac && test ! -e /var/run/docker.sock || exit 1
test -e /sys/fs/cgroup/cgroup.controllers
if ! id jakub >/dev/null 2>&1; then
  useradd -m -d /Users/jakub -s /bin/bash -u 1000 jakub
fi
test "$(id -u jakub)" = 1000
test "$(id -G jakub)" = 1000
sed -i 's|http://ports.ubuntu.com|https://ports.ubuntu.com|g' /etc/apt/sources.list
# Session services start lazily. Never create a shared cluster or Redis server.
install -d -m755 /etc/postgresql-common/createcluster.d
echo 'create_main_cluster = false' >/etc/postgresql-common/createcluster.d/t3.conf
systemctl mask postgresql.service redis-server.service
apt-get update -qq
DEBIAN_FRONTEND=noninteractive xargs apt-get install -y --no-install-recommends < /opt/t3/packages.txt
ln -sfn /usr/bin/fdfind /usr/local/bin/fd
loginctl enable-linger jakub
test "$(getent passwd jakub | cut -d: -f6)" = /Users/jakub
install -m 644 /opt/t3/workspaces/t3_upstream.py /usr/local/bin/t3_upstream.py
install -m 755 /opt/t3/workspaces/t3-env /usr/local/bin/t3-env
install -m 644 /opt/t3/t3-workspaces.service /etc/systemd/system/
install -d -m755 /var/lib/t3-workspaces/{images,work,output,shared} /opt/t3/templates/postgres
seed=$(runuser -u jakub -- mktemp -d /Users/jakub/seed.XXXXXXXX)
runuser -u jakub -- /bin/bash /opt/t3/workspaces/postgres-template.sh "$seed"
mv "$seed/pgdata" /opt/t3/templates/postgres/16-v1
rm -rf -- "$seed"
install -m 755 /opt/t3/host /opt/t3/browse /usr/local/bin/
# Resolve Bash functions at load time so the provisioning check covers the full ABI.
cc -shared -fPIC -O2 -Wl,-z,now /opt/t3/jobs/supervise.c -o /opt/t3/jobs/supervise.so
/bin/bash --noprofile --norc -ec 'enable -f /opt/t3/jobs/supervise.so t3_supervise; enable -d t3_supervise'
chmod 755 /opt/t3/jobs/bash /opt/t3/jobs/scope.sh
install -m 644 /opt/t3/t3-work.nft /etc/nftables.conf
install -Dm644 /opt/t3/user-service.conf /etc/systemd/system/user@1000.service.d/t3.conf
install -Dm644 /opt/t3/user-manager.conf /etc/systemd/user.conf.d/t3.conf
install -Dm644 /opt/t3/t3-work.service /etc/systemd/user/t3-work.service
install -m 644 /opt/t3/t3-keys.socket /opt/t3/t3-keys@.service /etc/systemd/system/
install -d -m 700 /etc/t3-keys /etc/t3-keys/live
install -m 644 /dev/null /etc/t3-work
