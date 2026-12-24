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

let active = false;
export const sandboxActive = () => active;

// A developer can run another build in their session using a separate
// data directory. It has no manager socket, signing keys or provider launcher.
function isPrivatePreview(env: NodeJS.ProcessEnv, host: string | undefined) {
  if (host !== "127.0.0.1" || !env.T3_SESSION || !/^[a-f0-9]{32}$/.test(env.T3_SESSION))
    return false;
  const marker = NodeFS.lstatSync("/run/t3-session/context.json", { throwIfNoEntry: false });
  const socket = NodeFS.lstatSync("/run/t3-session/share.sock", { throwIfNoEntry: false });
  if (
    !marker?.isFile() ||
    marker.uid !== 65534 ||
    !socket?.isSocket() ||
    socket.uid !== 65534 ||
    NodeFS.existsSync("/etc/t3-work") ||
    NodeFS.existsSync("/run/t3-workspaces/control.sock")
  )
    return false;
  const line = NodeFS.readFileSync("/proc/self/cgroup", "utf8").trim();
  return (
    line.startsWith("0::/user.slice/") &&
    line.includes("-owner" + env.T3_SESSION + "-") &&
    (line.includes(".scope/") || line.endsWith(".scope")) &&
    NodeFS.existsSync("/sys/fs/cgroup" + line.slice(3) + "/cgroup.events")
  );
}

export function assertSandbox(platform: string, env: NodeJS.ProcessEnv, host?: string) {
  if (platform === "linux" && isPrivatePreview(env, host)) return;
  if (
    !inOuterSandbox(platform, env) ||
    env.T3CODE_OUTER_SANDBOX !== "t3-work.service" ||
    !installed("/etc/t3-work") ||
    !installed("/opt/t3/workspaces/enter.py") ||
    !NodeFS.lstatSync("/run/t3-workspaces/control.sock", { throwIfNoEntry: false })?.isSocket() ||
    env.T3CODE_JOB_RUNTIME !== "/opt/t3/jobs" ||
    !["scope.sh", "entry.sh", "bash", "supervise.so", "capture.py", "deadline.py"].every((file) =>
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
  active = true;
}

export const scopeOwner = (threadId: string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32);

export const scopeAgent = (label: string) => label.replace(/-owner[0-9a-f]{32}$/, "");
