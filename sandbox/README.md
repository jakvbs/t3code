# T3 on the shared Linux workstation

The web fork runs inside one enrolled Ubuntu machine. macOS runs Tailscale Serve and the Host Bridge. The server refuses to open its database outside the enrolled Linux service. A missing VM, key, job runtime or cgroup is a startup error. The web client uses the same environment ID, HTTPS origin and cookie namespace across the change of upstream port.

## Runtime

- The server, terminals, projects, provider state and browsers live on the Linux filesystem. The OrbStack profile disables host mounts, SSH forwarding and shared networking. The user manager depends on the outbound firewall. Private network destinations are blocked except for the machine DNS resolver and DHCP.
- Each provider scope and terminal belongs to a thread. Separate job cgroups identify provider shell commands. Stops check current ownership and identity before writing to `cgroup.kill`. A terminal or a process outside an instrumented job can have a port without a job log.
- The Jobs panel groups ports by process. The output viewer reads captured stdout and stderr. It never writes terminal input. History shows the latest 40 jobs with output in that thread. The private SQLite store retains at most 512 jobs with up to 128 KiB and 256 chunks per job. TTYs, private provider streams and files redirected by the command are outside that tap. Commands that print secrets can leave them in history.
- Resource readings cover the session, the Linux machine and macOS. Machine limits are ceilings. Actual memory is bounded by the running OrbStack kernel. Threads share one Linux account and the same working files. Cgroups provide process ownership and accounting. Treat this as a trusted workstation. Use an additional isolation boundary for untrusted code.

## Host access

The bridge starts with zero grants. The authenticated owner can switch on access for one thread at the Tailscale origin. The Linux transport checks peer credentials and asks the running server to resolve the unit. It has no grant operation. Workers receive their own identities. The panel and bridge both enforce a 10-second delay before another grant. Revocation is immediate.

Run `host status` or `host exec -- /usr/bin/uname -s` in an owned session. Explicit execution uses the Mac account with its full privileges and home directory. Turning access off closes outstanding process groups and blocks new calls. Stopping a session, losing the control channel or restarting the bridge clears grants. A program which deliberately creates its own session, schedules work elsewhere or changes the host can outlive a grant. Revocation cannot undo changes.

## Deployment

1. On the Mac, `bash sandbox/provision.sh` creates a fresh machine using the pinned, locally cached Linux toolchain bundle. It refuses to overwrite a machine. Record the machine ID and verify isolation. Provision the three 32-byte signing keys in root-only `/etc/t3-keys/live` through the administrative channel. Keep provider credentials and the runtime bundle out of Git.
2. Build the server bundle and web client from the same commit. `bash sandbox/stage.sh "$id"` prepares an immutable Linux release. `bash sandbox/stage-bridge.sh "$id"` prepares the matching Mac bridge. Neither command changes live traffic. The launcher in the workstation configuration reads the pinned ID from the bridge release.
3. Before migration, confirm that all turns are idle. Quiesce the current writer. Back up the state with the SQLite backup API. Transfer the final project changes, attachments, settings, provider sessions and state. Preserve the environment ID, signing keys, user home paths and cookie namespace. Verify database integrity and thread counts. Never run two schedulers against the live identity.
4. Switch the guest `/opt/t3/current` and Mac `~/.t3-fork/current` release links while stopped. Start the bridge. It verifies and boots the machine and starts `t3-work.service`. Route `/api/host-access` to loopback port 5743 and `/` to loopback port 5737 through Tailscale Serve. Verify the environment, authenticated WebSocket, grant state and previous sessions. Preserve unrelated routes.
5. For recovery, stop writes first. Keep the latest database, provider state and worktrees together. Restore a verified Linux release against that state. Older snapshots are for recovery and must never silently replace later writes.

## Checks

On the Mac run `node --test sandbox/test/*.test.mjs`. In the guest run `sandbox/test/guard.sh` and `sandbox/test/jobs.sh` as the unprivileged user. The latter uses a temporary scope and database. `test/model.mjs` serves deterministic responses on guest loopback for active-turn tests with a separate Codex profile and `test/witness.py`. Never point a real account at a test model endpoint.
