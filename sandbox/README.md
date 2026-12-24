# T3 on the shared Linux workstation

The web fork runs inside one enrolled Ubuntu machine. macOS runs Tailscale Serve and the Host Bridge. The server refuses to open its database outside the enrolled Linux service. A missing VM, key, job runtime or cgroup is a startup error. The web client uses the same environment ID, HTTPS origin and cookie namespace across the change of upstream port.

## Runtime

- The server, terminals, projects, provider state and session browsers live on the Linux filesystem. The OrbStack profile disables host mounts, SSH forwarding and shared networking. The user manager depends on the outbound firewall. Private network destinations are blocked except for the machine DNS resolver and DHCP.
- Each provider scope and terminal belongs to a thread. Separate job cgroups identify provider shell commands. Stops check current ownership and identity before writing to `cgroup.kill`. A terminal or a process outside an instrumented job can have a port without a job log.
- For captured Bash commands, the supervisor waits for both output streams. A writer that stays open beyond the grace period triggers a warning directing the caller to Jobs for later output. Incomplete delivery changes a zero exit status to 125 and preserves a nonzero exit status or signal. Check side effects before retrying. A busy history database can lose history independently of command output.
- The Jobs panel groups ports by process. The output viewer reads captured stdout and stderr. It never writes terminal input. History shows the latest 40 jobs with output in that thread. The private SQLite store retains at most 512 jobs with up to 128 KiB and 256 chunks per job. TTYs, private provider streams and files redirected by the command are outside that tap. Commands that print secrets can leave them in history.
- Resource readings cover the session, the Linux machine and macOS. Machine limits are ceilings. Actual memory is bounded by the running OrbStack kernel. A private Linux home, mount, process, network and IPC namespaces isolate development sessions. This is a single-user workstation. Sessions have access to the owner's provider profiles and initial history. Use a separate machine for untrusted code.

## Working in a session

Each session owns a persistent overlay over the same immutable Linux home image. A read after a restart restores the registered volume. Diff reports missing repositories and checkpoint baselines alongside changes from readable repositories. If the entire volume is unavailable, the read fails. Starting a local child snapshots the parent's pending changes, including files outside Git. The manager copies the overlay delta using filesystem reflinks, releases the parent and registers the child only after preparation succeeds. Unrelated sessions can keep working during the copy.

Children see the transcript and search index snapshot in the image. The parent's provider state, transcripts, session-search index, temporary files, live processes and running databases stay with the original session. A Codex side chat can request a private copy of the source history through the selected completed turn. Only a source with no assigned workspace can fall back to pre-migration history in the image. A stopped child's successor can take over its volume, including database files. The manager rejects a live predecessor, a different parent, a second claimant and any attempt by the retired owner to re-enter. The previous owner keeps its own job logs.

At creation, each new volume, including a child's, gets private copies of the Linux owner's available login files. The unprivileged Linux owner copies only single-link regular files and writes them with mode 0600. A missing file leaves that login unset. Symlinks and special files block initialization. Remounts and successor transfers preserve the volume's own changes. The trial image (`check`) skips initialization. After a cold migration, a child opened before its parent starts from the same image without a parent delta.

The login list covers Claude (`~/.claude/.credentials.json`), Codex (`~/.codex/auth.json`), Gemini (`~/.gemini/oauth_creds.json`), OpenCode (`~/.local/share/opencode/auth.json`), Pi (`~/.pi/agent/auth.json`) and Antigravity (`antigravity-oauth-token` under `~/.gemini/antigravity-cli` and `~/.t3-fork/userdata/providers/antigravity/<profile>/antigravity-acp`). Each Antigravity provider profile ID has 64 lowercase hexadecimal characters. The manager rejects images containing these logins. The image retains profile history and static Linux settings, including OpenCode configuration. It skips OpenCode data, state and caches.

- A local `delegate_task` needs only a task. A stable `clientRequestId` makes retries idempotent. Use `resumeFrom` with a stopped child thread ID for a handoff. The project selects the starting directory. A session can use multiple projects.
- `t3-env repos` lists ordinary checkouts under the Linux owner's `~/.repos` independently of the Mac. The manager refreshes one checkout at a time in the background. It checks the current branch's same-name upstream on GitHub over HTTPS as UID 1000 using the Linux Git credential helper. A rewrite updates only the remote-tracking ref. Local branches, index and working files stay intact.
- `t3-env repos --status` shows the latest catalog check, selected commit and ahead/behind counts. When the configured remote check fails or the branch disappears, the manager can select a cached direct tracking ref. Its last verification time can be unknown after a restart. Without a usable commit a new import fails and a preinstalled checkout stays at its image version. Only a checkout without a matching upstream uses the owner's local commit.
- A fresh session checks Legible, T3 and dotfiles in parallel before exposing the image overlay. Concurrent sessions share in-flight checks. These preinstalled projects keep all tracked files and existing dependencies. `t3-env open NAME` checks another project on first import. It creates private Git history with a sanitized GitHub origin and omits local changes, hooks, external links, package caches and common credential files from the working tree. Git history can still contain private information. Keep secrets outside checkouts. Reopening, resuming and inheriting preserve private work.
- Before pushing an existing branch, run `t3-env check-push` in the session checkout. It prints the ordinary push command only if HEAD includes the verified remote tip. Review missing commits before retrying. Git can still reject the push if another session advances the branch after the check.
- Interactive terminals use Zsh with the Linux dotfiles. Scripts can still use Bash. On a provisioned workstation, trusted sessions may request development secrets explicitly through `ksecret`. The encrypted reader credential stays in the system service. Trial sessions and offline `t3-env test` commands have no direct mount of this socket. Use a separate machine for untrusted code.
- `t3-env start` starts private PostgreSQL 16 and Redis on 5432 and 6379. Both are optional. `t3-env status` and `t3-env stop` inspect and stop them. Closing a session stops its processes and preserves its data. Volatile runtime files are lost on reboot. New sessions queue in arrival order under memory pressure. The agents slice enforces limits independently of command names.
- To share a port with another session, run `t3-env share 3000` and use the returned connect command within five minutes. The single-use code preserves port 3000 by default. Pass `--port 3030` if needed. Apps may restrict the origin. `t3-env revoke 3000` closes the route and connections.
- `t3-env test -- COMMAND` uses loopback only. `t3-env test --online -- COMMAND` allows public networking. Ordinary development commands retain public networking. Commit in the child's private checkout. Run `t3-env publish` there and give the token to its parent. Specify `--base REV` for additional repositories. Use `t3-env integrate --branch main TOKEN -- COMMAND` in the clean parent checkout. It replays against the current head in a fresh checkout, verifies the assignment and runs the command before a fast-forward. Use `--verify-only` for review. SQL migrations require `--migrate FILE` and run against a fresh database. No integration writes to the Mac.
- Pause holds automated follow-ups across restarts. Stop also terminates owned processes. Resume releases the queue. A developer can run another server on 127.0.0.1 inside a session with its own `--base-dir`. That preview cannot create other sessions.

## Preview a session app in Agent Edge

Start an HTTP app in your Linux session. With an authenticated Mac Host Bridge that supports session previews, run `browse navigate http://localhost:5173/ --keepVisible` or `browse tabs new http://localhost:5173/` using your app's port. T3 creates the route on demand and opens a visible tab in Agent Edge on the Mac. In the primary environment, clicking a local HTTP link in chat or a discovered port in Jobs does the same.

Typing `localhost` in the Mac address bar still reaches the Mac. To get a URL you can paste there, run `t3-env edge 5173` in the session. Each app gets a distinct Mac loopback origin. If routing fails, T3 never falls back to Mac localhost.

Run `t3-env edge --list` to see this session's links and `t3-env edge --close PORT` to close one. Stopping the session stops the app. Losing the bridge also closes the links. An open tab may still show the last page, but the link no longer serves a live app.

Previews work with Host Access off and grant no Mac shell. Authenticated sessions share the Agent Edge profile, including its tabs and sign-ins. `browse --help` lists the browser-only allowlist. Close only tabs you opened.

## Host access

The bridge starts with zero grants. It verifies the pinned machine, isolation and mounts before connecting and while connected. A failed verification revokes access. Missing resource samples expire independently. The authenticated owner can switch on access for one thread at the Tailscale origin. The Linux transport checks peer credentials and asks the running server to resolve the unit. It has no grant operation. Workers receive their own identities. The panel and bridge both enforce a 10-second delay before another grant. Revocation is immediate.

Run `host status` or `host exec -- /usr/bin/uname -s` in an owned session. Explicit execution uses the Mac account with its full privileges and home directory. Turning access off closes outstanding process groups and blocks new calls. Stopping a session, losing the control channel or restarting the bridge clears grants. A program which deliberately creates its own session, schedules work elsewhere or changes the host can outlive a grant. Revocation cannot undo changes.

## Deployment

Run `vp run check:changed <base>` before publishing. On Linux, `bash sandbox/test/run.sh` runs the guest and bridge suites and fails on skipped tests. Check real cgroups and mounts separately on a disposable appliance with the candidate installed. Run `sandbox/test/guard.sh` and `sandbox/test/jobs.sh` as UID 1000. Reserve `sandbox/test/workspace.py` for the disposable `check` image.

For a code-only update keep the registry, volumes and image in place. Stage both releases and the following helpers from the same commit. Keep the prior helpers, modes and release links together for rollback.

1. Stage the tracked contents of `sandbox/jobs/` on the guest. Build the builtin with the guest's Bash 5 and make the runtime readable by UID 1000.

   ```bash
   cc -shared -fPIC -O2 -Wl,-z,now supervise.c -o supervise.so
   chmod 755 bash scope.sh
   chmod -R a+rX .
   ```

2. Stage the changed helpers under `/opt/t3` in the same layout as `sandbox/`. Include the Edge tunnel in the workspace helpers. After any toolchain update install the matching `host`, `browse`, `t3-env` executables and the adjacent `t3_upstream.py` in `/usr/local/bin`. Use `bash sandbox/stage-bridge.sh "$id"` on the Mac.
3. Wait until sessions are idle and back up SQLite state. Stop the bridge, the user service `t3-work.service` and then the system service `t3-workspaces.service`. Install the staged guest helpers and switch both release links. Check the installed Bash builtin as the service user before starting anything.

   ```bash
   runuser -u jakub -- /bin/bash --noprofile --norc -ec 'enable -f /opt/t3/jobs/supervise.so t3_supervise; enable -d t3_supervise'
   ```

4. Start the workspace manager first, then the server, then the bridge. Verify the environment ID, served assets, authenticated WebSocket, bridge connection and default-off grants. Read a Diff in an inactive session before opening its terminal. Run a captured Bash command and `node sandbox/test/edge-live.mjs` with Agent Edge connected and Host Access off. To roll back, follow the same stop and start order with the previous helpers and both previous releases. Preserve the current databases and workspaces.

### Fresh machine or cold migration

1. On the Mac, `bash sandbox/provision.sh` creates a fresh machine using the pinned, locally cached Linux toolchain bundle. It refuses to overwrite a machine. Record the machine ID and verify isolation. Provision the three 32-byte signing keys in root-only `/etc/t3-keys/live` through the administrative channel. Keep provider credentials and the runtime bundle out of Git.
2. Build the server bundle and web client from the same commit. `bash sandbox/stage.sh "$id"` prepares an immutable Linux release. `bash sandbox/stage-bridge.sh "$id"` prepares the matching Mac bridge. Neither command changes live traffic. The launcher in the workstation configuration reads the pinned ID from the bridge release.
3. Before migration, confirm that all turns are idle. Quiesce the current writer. Back up the state with the SQLite backup API. Transfer the final project changes, attachments, settings, provider sessions and state. Preserve the environment ID, signing keys, user home paths and cookie namespace. Verify database integrity and thread counts. Never run two schedulers against the live identity.
4. With the manager stopped, migrate old sessions offline and keep the original volumes, registry and images together in a separate backup. Start with a fresh workspace registry. The manager refuses a registry that refers to another image. It never migrates or deletes old volumes.
5. Build a fresh lower layer on the appliance with `/opt/t3/workspaces/image.sh create /var/lib/t3-seed.XXXXXXXX` as the Linux owner. Use a root-owned directory from `mktemp -d /var/lib/t3-seed.XXXXXXXX` with mode 0711 and a new `home` owned by UID 1000 with mode 0700. Refresh projects and accounts only in staging. The `create` and `accounts` steps exclude the listed login files and clear stale staged copies. Choose a new VERSION for each image. Move the staging directory to `/var/lib/t3-workspaces/images/VERSION`, write VERSION to `/var/lib/t3-workspaces/current` and enable and start `t3-workspaces.service`. Publish only non-sensitive, read-only artifacts in `/var/lib/t3-workspaces/shared`.
6. Switch the guest `/opt/t3/current` and Mac `~/.t3-fork/current` release links while stopped. Start the bridge. It verifies and boots the machine and starts `t3-work.service`. Enable `t3-work.service` with `systemctl --user enable t3-work.service` as the Linux owner so it starts at boot. Route `/api/host-access` to loopback port 5743 and `/` to loopback port 5737 through Tailscale Serve. Verify the environment, authenticated WebSocket, grant state and previous sessions. Restart the guest and verify that the server starts and the bridge reconnects. Preserve unrelated routes.
7. For recovery, stop writes first. Keep the latest database, provider state and worktrees together. Restore a verified Linux release against that state. Older snapshots are for recovery and must never silently replace later writes.

## Recover Pi and Antigravity history

Run this one-time transfer on the trusted Mac from the matching checkout, with writers stopped and the original session-search index still intact. Use Python 3.9 or newer. Confirm the enrolled machine ID in `$id`. A fresh provision installs the helper with `image.sh`. On an existing appliance, stage `history.py`, `store.py` and `image.sh` from `sandbox/workspaces/` in `/opt/t3/workspaces/` before using them. Keep raw conversation text private. It can contain sensitive data.

```bash
set -euo pipefail
transfer_history() {
  python3 -I sandbox/workspaces/history.py export |
    orb run -m "$id" -u jakub -w /Users/jakub python3 -I /opt/t3/workspaces/history.py "$@"
}
transfer_history import
transfer_history verify
```

The exporter reads only `path` and `harness` for `agy` and `pi` in `~/.local/share/legible/session-search/index.db`. It streams a tar of regular transcript files. Both ends restrict Pi to `.pi/agent/sessions/**/*.jsonl` and direct `.bb/pi-bridge-sessions/*.jsonl` children. Antigravity allows only `brain/<id>/.system_generated/logs/transcript.jsonl` under `.gemini/{antigravity,antigravity-acp,antigravity-cli}` and the Antigravity ACP profiles in `.t3/{userdata,dev}` or `.t3-fork/userdata`. The transfer excludes databases and account files. Use the paired importer so it checks paths, link types, file counts and checksums before accepting the transfer.

Compare the JSON reports on stderr. Both sides must exit successfully and agree on `agy` and `pi` file counts, `bytes` and `sha256`. The digest covers sorted relative paths and file contents. Several files may belong to one session. Import creates missing files privately, keeps identical files and stops on a conflict. After an interruption or conflict, check the source and retry. Completed files stay in place. Verification reads the same stream and checks only its files without writing. Rebuild the Linux search index from the restored files when ready.

Before publishing the new image, run the usual `image.sh create` or `accounts` on the appliance. Both copy the additional transcript paths from the Linux home without depending on its index. The existing account roots already cover `.gemini` and `.t3-fork/userdata/providers`. If you separately prepared sanitized, closed and checkpointed Antigravity summary databases in the Linux home, explicitly list only those files, one relative path per line matching `.t3/{userdata,dev}/providers/antigravity/<profile>/antigravity-acp/conversation_summaries.db`. As the Linux owner run `/opt/t3/workspaces/image.sh summaries "$stage" < paths.txt`. From the Mac run `transfer_history verify "$stage"` with the same `/var/lib/t3-seed.XXXXXXXX` staging path before publishing. Never modify a published image.

## Checks

Run `python3 -I -B -m unittest discover -s sandbox/test -p 'test_*.py'` on Linux for the offline migration and workspace checks. They use synthetic homes, SQLite fixtures, GNU cp and rsync. The workspace tests inspect mount options without requiring root.

On the Mac run `node --test sandbox/test/*.test.mjs`. In the guest run `sandbox/test/guard.sh` and `sandbox/test/jobs.sh` as the unprivileged user. The latter uses a temporary scope and database. `test/model.mjs` serves deterministic responses on guest loopback for active-turn tests with a separate Codex profile and `test/witness.py`. Never point a real account at a test model endpoint. On the dedicated check image only, run `python3 -I - < sandbox/test/workspace.py` as root. The test briefly changes the agents slice memory threshold and restores it.
