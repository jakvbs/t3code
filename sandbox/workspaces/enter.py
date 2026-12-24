"""Unprivileged entry point. The kernel, never an argument, identifies the session."""
import ctypes
import json
import os
from pathlib import Path
import signal
import socket
import sys

LIB = ctypes.CDLL(None, use_errno=True)
HERE = Path("/mnt")
HOME = Path("/Users/jakub")
RUN = Path("/run/t3-workspaces")
STORAGE = Path("/var/lib/t3-workspaces")
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC = 1, 2, 4, 8
MS_REMOUNT, MS_BIND, MS_REC, MS_PRIVATE = 32, 4096, 16384, 1 << 18


def check(status, message):
    if status < 0:
        error = ctypes.get_errno()
        raise OSError(error, f"{message}: {os.strerror(error)}")


def mount(source, target, kind, flags, options=""):
    check(LIB.mount(os.fsencode(source), os.fsencode(target), kind.encode(),
                    ctypes.c_ulong(flags), options.encode()), f"mount {target}")


def directory(target):
    path = HERE / str(target).lstrip("/")
    path.mkdir(parents=True, exist_ok=True)
    return path


def bind(source, target=None, *, write=False, device=False):
    source = Path(source)
    target = HERE / str(target or source).lstrip("/")
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        target.mkdir(exist_ok=True)
    else:
        target.touch()
    mount(source, target, "", MS_BIND | (MS_REC if str(source) == "/usr" else 0))
    flags = MS_BIND | MS_REMOUNT | MS_NOSUID
    if not device:
        flags |= MS_NODEV
    if not write:
        flags |= MS_RDONLY
    # In a child user namespace Linux locks inherited mount flags.
    existing = os.statvfs(target).f_flag
    flags |= existing & (MS_RDONLY | MS_NODEV | MS_NOSUID | MS_NOEXEC)
    mount("", target, "", flags)


def pivot():
    os.chdir(HERE)
    # pivot_root(".", ".") drops every path to the appliance, including old cwd.
    syscall = {"aarch64": 41, "x86_64": 155}[os.uname().machine]
    check(LIB.syscall(syscall, b".", b"."), "pivot_root")
    check(LIB.umount2(b".", 2), "detach old root")
    os.chdir("/")
    mount("", "/", "", MS_REMOUNT | MS_NOSUID | MS_NODEV | MS_RDONLY)
    check(LIB.prctl(38, 1, 0, 0, 0), "no_new_privs")
    check(LIB.prctl(47, 4, 0, 0, 0), "clear ambient capabilities")
    for cap in range(41):
        check(LIB.prctl(24, cap, 0, 0, 0), "drop bounding capability")
    # Also clear effective, permitted and inheritable sets for the reaper.
    header = (ctypes.c_uint * 2)(0x20080522, 0)
    data = (ctypes.c_uint * 6)()
    check(LIB.capset(header, data), "drop capabilities")


def root():
    mount("", "/", "", MS_REC | MS_PRIVATE)
    mount("tmpfs", HERE, "tmpfs", MS_NOSUID | MS_NODEV, "size=16m,mode=755")


def keeper():
    # PID 1 has no view of the appliance, no command interface, and reaps orphans.
    root()
    check(LIB.sethostname(b"workspace", 9), "set hostname")
    pivot()
    os.write(1, b"ready\n")
    os.close(1)
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    while True:
        signal.pause()


def filesystem(owner, scope, workspace, trial):
    root()
    bind("/usr")
    for name in ("bin", "sbin", "lib", "lib64"):
        if (Path("/usr") / name).is_dir():
            (HERE / name).symlink_to("usr/" + name)
    for name in ("ld.so.cache", "ld.so.conf", "ld.so.conf.d", "nsswitch.conf", "passwd",
                 "group", "services", "protocols", "hosts", "os-release", "localtime",
                 "ssl/certs", "ssl/openssl.cnf", "ca-certificates", "fonts", "alternatives",
                 "terminfo", "gitconfig", "python3", "inputrc", "bash.bashrc", "zsh", "mime.types",
                 "login.defs", "profile", "profile.d", "postgresql-common", "environment"):
        src = Path("/etc") / name
        if src.exists():
            bind(src)
    bind("/etc/resolv.conf")
    for name in ("npm", "platform", "node_modules", "jobs", "templates"):
        if (Path("/opt/t3") / name).is_dir():
            bind(Path("/opt/t3") / name)
    # ACP uses both the program name and the resolved Node entry point.
    release = Path("/opt/t3/current").resolve(strict=True)
    if release.parent != Path("/opt/t3") or not release.name.startswith("release."):
        raise ValueError("Unenrolled application release")
    bind(release)
    (HERE / "opt/t3/current").symlink_to(release)
    if trial and Path("/opt/t3/cc-test").is_file():
        bind("/opt/t3/cc-test")
    for dev in ("null", "zero", "full", "tty", "random", "urandom"):
        bind(Path("/dev") / dev, write=True, device=True)
    mount("devpts", directory("/dev/pts"), "devpts", MS_NOSUID | MS_NOEXEC,
          "newinstance,ptmxmode=0666,mode=0620")
    for name, target in (("ptmx", "pts/ptmx"), ("fd", "/proc/self/fd"),
                         ("stdin", "fd/0"), ("stdout", "fd/1"), ("stderr", "fd/2")):
        (HERE / "dev" / name).symlink_to(target)
    mount("proc", directory("/proc"), "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC)
    bind("/sys/fs/cgroup" + scope, write=True)
    directory("/var")
    (HERE / "var/tmp").symlink_to("/tmp")
    (HERE / "var/run").symlink_to("/run")
    bind(RUN / owner / "tmp", "/tmp", write=True)
    bind(RUN / owner / "shm", "/dev/shm", write=True)
    bind(RUN / owner / "runtime", "/run/user/1000", write=True)
    bind(RUN / owner / "session", "/run/t3-session")
    if not trial and Path("/run/t3-dev").is_dir():
        bind("/run/t3-dev")
    if Path("/run/t3-bridge").is_dir():
        bind("/run/t3-bridge")
    bind(STORAGE / "output" / owner, "/run/t3-output", write=True)
    bind(STORAGE / "inbox" / owner, "/run/t3-inbox")
    # Explicitly published, non-secret files (e.g. installation receipts).
    if (STORAGE / "shared").is_dir():
        bind(STORAGE / "shared")
    bind(STORAGE / "work" / workspace / "data", "/var/lib/t3-data", write=True)
    bind(STORAGE / "work" / workspace / "home", HOME, write=True)
    # The browser's private file links also work in shells and Git commands.
    directory(RUN / owner).joinpath("home").symlink_to(HOME)
    directory(STORAGE / "work" / workspace).joinpath("home").symlink_to(HOME)
    if not trial:
        bind(HOME / ".t3-fork/userdata/attachments", "/run/t3-attachments")
    pivot()


def request():
    with socket.socket(socket.AF_UNIX) as control:
        control.settimeout(225)
        control.connect(str(RUN / "control.sock"))
        req = {"op": "enter"}
        cwd = Path.cwd()
        if cwd.is_relative_to(HOME / ".repos") and cwd != HOME / ".repos":
            req["repository"] = cwd.relative_to(HOME / ".repos").parts[0]
        control.sendall(json.dumps(req).encode() + b"\n")
        info = json.loads(control.makefile("rb").readline(4096))
    if "error" in info:
        raise RuntimeError(info["error"])
    if info.get("waitMs", 0) > 1000:
        print(f"Sandbox admitted session after {info['waitMs']} ms in the memory queue", file=sys.stderr)
    return info


def launch():
    cwd = Path.cwd()
    info = request()
    args = sys.argv[1:]
    vcs = args[0] == "--vcs"
    if vcs:
        cwd = Path(args[1])
        args = args[2:]
    for alias in (STORAGE / "work" / info["workspace"] / "home", RUN / info["owner"] / "home"):
        if cwd.is_relative_to(alias):
            cwd = HOME / cwd.relative_to(alias)
    if not cwd.is_relative_to(HOME) or ".." in cwd.parts:
        raise PermissionError("Expected this session's private working directory")
    scope = Path("/proc/self/cgroup").read_text().strip().removeprefix("0::").removesuffix("/runtime")
    if "-owner" + info["owner"] + "-" not in scope:
        raise PermissionError("This scope is not registered")
    fds = [os.open(f"/proc/{info['pid']}/ns/{name}", os.O_RDONLY | os.O_CLOEXEC)
           for name in ("user", "net", "uts", "ipc", "pid")]
    for fd in fds:
        os.setns(fd)
        os.close(fd)
    child = os.fork()
    if child:
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT):
            signal.signal(sig, lambda number, _: os.kill(child, number))
        status = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
        os._exit(128 - status if status < 0 else status)
    os.unshare(os.CLONE_NEWNS)
    filesystem(info["owner"], scope, info["workspace"], info["trial"])
    os.chdir(cwd)
    for key in ("DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "ORBSTACK", "OLDPWD",
                "T3CODE_JOB_RUNTIME", "T3CODE_OUTER_SANDBOX"):
        os.environ.pop(key, None)
    os.environ.update(HOME=str(HOME), XDG_RUNTIME_DIR="/run/user/1000", TMPDIR="/tmp",
                      T3_WORKSPACE=info["workspace"], T3_SESSION=info["owner"],
                      T3_JOB_DB="/run/t3-output/job-output.sqlite", T3_PROVIDER_PID=str(os.getpid()))
    # Capture the base inside the private root. Git must never evaluate
    # a project's configuration in the manager's mount namespace.
    os.environ["PWD"] = str(cwd)
    if not vcs and Path("/usr/local/bin/t3-env").exists():
        import subprocess
        project = Path("/run/t3-session/project")
        target = Path(project.read_text()) if project.exists() else cwd
        if target.is_dir():
            subprocess.run(["/usr/local/bin/t3-env", "record-base"], cwd=target,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=5)
    # Keep provider RPC, PTY and stdio descriptors that T3 supplied deliberately.
    os.execvp(args[0], args)


if os.getuid() != 1000:
    raise PermissionError("Unprivileged session required")
if sys.argv[1:] == ["--keeper"]:
    keeper()
else:
    launch()
