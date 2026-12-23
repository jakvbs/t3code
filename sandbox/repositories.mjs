import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeEvents from "node:events";

// Only direct, real Git directories. Commands, paths and archive filters never come from the guest.
const namePattern = /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,199}$/;
export function repositories(root) {
  return NodeFS.readdirSync(root, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() || !namePattern.test(entry.name)) return false;
      const git = NodePath.join(root, entry.name, ".git");
      return (
        NodeFS.lstatSync(git, { throwIfNoEntry: false })?.isDirectory() &&
        NodeFS.lstatSync(NodePath.join(git, "HEAD"), { throwIfNoEntry: false })?.isFile()
      );
    })
    .map((entry) => entry.name)
    .sort();
}

const skip = [
  ".DS_Store",
  "node_modules",
  ".pnpm-store",
  ".venv",
  "__pycache__",
  ".turbo",
  ".env",
  ".env.*",
  ".envrc",
  ".direnv",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.keystore",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
  "secrets.json",
  "*.tfstate*",
  "*.sock",
  "*/.git/config",
  "*/.git/config.worktree",
  "*/.git/credentials",
  "*/.git/objects/info/alternates",
  "*/.git/hooks",
  "*/.git/logs",
  "*/.git/worktrees",
  "*/.git/modules",
  "*/.git/FETCH_HEAD",
  "*/.git/*.lock",
  "*/.git/fsmonitor--daemon.ipc",
];

export function archive(root, name) {
  if (!repositories(root).includes(name)) throw new Error("Unknown repository");
  return NodeChildProcess.spawn(
    "/usr/bin/tar",
    [
      "--no-xattrs",
      "--no-acls",
      "--no-mac-metadata",
      "--no-fflags",
      "-cf",
      "-",
      ...skip.flatMap((pattern) => ["--exclude", pattern]),
      "--",
      name,
    ],
    {
      cwd: root,
      env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 110000,
    },
  );
}

function publicOrigin(root, name) {
  const config = NodePath.join(root, name, ".git", "config");
  const info = NodeFS.lstatSync(config, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 1024 * 1024) return "";
  const section = NodeFS.readFileSync(config, "utf8")
    .split(/^\s*\[/m)
    .find((s) => s.startsWith('remote "origin"]'));
  const match = section?.match(
    /^\s*url\s*=\s*(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\s*$/m,
  );
  return match ? "https://github.com/" + match[1] : "";
}

export function repositoryBridge({ root, orb, machineId, send }) {
  let prior = "";
  const transfers = new Set();
  const publish = () => {
    try {
      const names = repositories(root);
      if (JSON.stringify(names) !== prior) {
        send({ type: "catalog", names });
        prior = JSON.stringify(names);
      }
    } catch {
      if (prior) send({ type: "catalog", names: [] });
      prior = "";
    }
  };
  publish();
  let timer;
  const observe = () => {
    clearTimeout(timer);
    timer = setTimeout(publish, 160);
  };
  const watcher = NodeFS.existsSync(root)
    ? NodeFS.watch(root, { persistent: false }, observe)
    : undefined;
  watcher?.on("error", () => watcher.close());
  // A clone may create HEAD after the parent directory notification.
  const scan = setInterval(publish, 3000);
  scan.unref();
  const snapshot = async ({ id, name }) => {
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return;
    let ok = false;
    const handles = [];
    try {
      if (transfers.size >= 4 || typeof name !== "string" || !repositories(root).includes(name))
        return;
      const origin = publicOrigin(root, name);
      const source = archive(root, name);
      handles.push(source);
      const dest = NodeChildProcess.spawn(
        orb,
        [
          "run",
          "-m",
          machineId,
          "-u",
          "jakub",
          "-w",
          "/",
          "/usr/bin/python3",
          "-I",
          "/opt/t3/workspaces/catalog.py",
          "receive",
          id,
          name,
          origin,
        ],
        { stdio: ["pipe", "ignore", "ignore"], timeout: 115000 },
      );
      handles.push(dest);
      for (const child of handles) transfers.add(child);
      const [a, b] = await Promise.all([
        NodeEvents.once(source, "close"),
        NodeEvents.once(dest, "close"),
        NodeStreamPromises.pipeline(source.stdout, dest.stdin),
      ]);
      ok = a[0] === 0 && b[0] === 0;
    } catch {
      ok = false;
    } finally {
      for (const child of handles) {
        if (child.exitCode === null) child.kill();
        transfers.delete(child);
      }
      send({ type: "snapshot-result", id, ok });
    }
  };
  return {
    snapshot,
    close() {
      watcher?.close();
      clearTimeout(timer);
      clearInterval(scan);
      for (const child of transfers) child.kill();
    },
  };
}
