import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

// A grant covers a foreground command and its process group, not an unattended daemon.
// Release that group immediately when the leader exits, even if a descendant holds stdout open.
export function startCommand(args) {
  const env = Object.fromEntries(
    ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "PATH", "TMPDIR"].flatMap((key) =>
      process.env[key] ? [[key, process.env[key]]] : [],
    ),
  );
  const child = NodeChildProcess.spawn(args[0], args.slice(1), {
    cwd: NodeOS.homedir(),
    env,
    detached: true,
    stdio: "pipe",
  });
  let group = child.pid;
  function stop() {
    if (!group || group < 2) return;
    const target = -group;
    group = undefined;
    try {
      process.kill(target, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") console.error("Could not stop host command group", error.code);
    }
  }
  child.once("exit", stop);
  return { child, stop };
}
