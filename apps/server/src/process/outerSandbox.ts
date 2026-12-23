// oxlint-disable-next-line effecttsgo/node-builtin-import -- systemd unit names need a synchronous, bounded identifier.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify the kernel and root-owned provisioning marker before opening state.
import * as NodeFS from "node:fs";

export const inOuterSandbox = (platform: string, env: NodeJS.ProcessEnv) =>
  platform === "linux" && env.T3CODE_OUTER_SANDBOX !== undefined;

// Fail before opening state when a scope could start without job ownership or a trusted shell.
function installed(path: string) {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.uid === 0 && (stat.mode & 0o022) === 0;
}

export function assertSandbox(platform: string, env: NodeJS.ProcessEnv) {
  if (
    !inOuterSandbox(platform, env) ||
    env.T3CODE_OUTER_SANDBOX !== "t3-work.service" ||
    !installed("/etc/t3-work") ||
    env.T3CODE_JOB_RUNTIME !== "/opt/t3/jobs" ||
    !["scope.sh", "entry.sh", "bash", "capture.py"].every((file) =>
      installed("/opt/t3/jobs/" + file),
    ) ||
    !NodeFS.existsSync("/sys/fs/cgroup/cgroup.controllers") ||
    !NodeFS.readFileSync("/proc/self/cgroup", "utf8")
      .trim()
      .endsWith("/app.slice/t3-work.service") ||
    NodeFS.existsSync("/mnt/mac") ||
    NodeFS.existsSync("/var/run/docker.sock")
  ) {
    throw new Error("T3 requires the isolated t3-work Linux service with cgroups v2.");
  }
}

export const scopeOwner = (threadId: string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32);

export const scopeAgent = (label: string) => label.replace(/-owner[0-9a-f]{32}$/, "");
