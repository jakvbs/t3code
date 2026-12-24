"""Rebuild only the project portion of an unpublished Linux home image."""
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).parent))
from catalog import EXCLUDE, checkout

PROJECTS = ("dotfiles", "legible", "t3code")


def git(repo, *args):
    return sp.run(["/usr/bin/git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null",
                   "-c", "core.fsmonitor=false", "-C", repo, *args],
                  stdout=sp.PIPE, check=True).stdout.rstrip(b"\n")


def revision(repo):
    if not checkout(repo) or git(repo, "rev-parse", "--is-shallow-repository") != b"false":
        raise ValueError(f"Expected a full Git checkout at {repo}")
    if git(repo, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"):
        raise ValueError(f"Dirty checkout at {repo}. Commit or move local changes before staging.")
    if b"origin" not in git(repo, "remote").splitlines():
        raise ValueError(f"Missing Git origin at {repo}")
    raw = git(repo, "config", "--local", "--no-includes", "--get-all", "remote.origin.url").decode()
    match = re.fullmatch(r"(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([\w.-]+/[\w.-]+)/?",
                         raw, re.ASCII)
    if not match or {".", ".."}.intersection(match[1].split("/")):
        raise ValueError(f"Expected a GitHub origin without credentials at {repo}")
    origin = "https://github.com/" + match[1]
    return git(repo, "rev-parse", "HEAD"), git(repo, "branch", "--show-current"), origin


def snapshot(source, target, version):
    head, branch, origin = version
    # Fetch committed objects only. A filesystem copy also brings local config,
    # hooks, stashes, discarded objects and ignored workstation files.
    target.mkdir(parents=True)
    git(target, "init", "-q")
    git(target, "remote", "add", "origin", origin)
    git(target, "fetch", "-q", "--no-write-fetch-head", "--tags", source, "HEAD",
        "+refs/remotes/origin/*:refs/remotes/origin/*")
    git(target, "checkout", "-q", *(["-b", branch] if branch else ["--detach"]), head)
    if branch and git(target, "branch", "-r", "--list", b"origin/" + branch):
        git(target, "branch", "--set-upstream-to", b"origin/" + branch)

    ignored = git(source, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")
    modules = [path for path in ignored.split(b"\0")
               if path == b"node_modules/" or path.endswith(b"/node_modules/")]
    if modules:
        sp.run(["/usr/bin/rsync", "-rltp", "--from0", "--files-from=-", "--exclude=.git",
                *("--exclude=" + pattern for pattern in EXCLUDE if pattern != "node_modules"),
                "--", str(source) + "/", target], input=b"\0".join(modules), check=True)
    if target.name in ("legible", "t3code") and (target / "package.json").is_file():
        modules_root = target / "node_modules"
        if modules_root.is_symlink() or not modules_root.is_dir() or not any(modules_root.iterdir()):
            raise ValueError(f"Install dependencies in {source} before staging")
    if revision(target) != version:
        raise ValueError(f"Staged revision differs from {source}")


def stage_projects(home, dest):
    config = home / ".legible"
    if config.is_symlink() or not config.is_dir():
        raise ValueError(f"Expected a separate configuration directory at {config}")
    sources = home / ".repos"
    if sources.is_symlink():
        raise ValueError(f"Expected a directory at {sources}")
    versions = {name: revision(sources / name) for name in PROJECTS}
    with tempfile.TemporaryDirectory(dir=dest) as folder:
        fresh = Path(folder)
        for name, version in versions.items():
            snapshot(sources / name, fresh / ".repos" / name, version)
        sp.run(["cp", "-a", "--reflink=auto", "--", config, fresh], check=True)
        for name, version in versions.items():
            if revision(sources / name) != version:
                raise ValueError(f"Source changed while staging {name}")
        # Rename the old entry itself, even when .legible points into dotfiles.
        for entry in (".legible", ".repos"):
            old = dest / entry
            if old.is_symlink() or old.exists():
                old.rename(fresh / ("previous" + entry))
            (fresh / entry).rename(old)


if __name__ == "__main__":
    dest = Path(sys.argv[1])
    if (os.getuid() != 1000 or Path.home() != Path("/Users/jakub") or dest.resolve(strict=True) != dest
            or not re.fullmatch(r"/var/lib/t3-seed\.[A-Za-z0-9]{8}/home", str(dest))):
        sys.exit("Use image.sh with an unpublished staging directory as the Linux owner")
    try:
        stage_projects(Path.home(), dest)
    except (OSError, ValueError, sp.CalledProcessError) as error:
        sys.exit(f"Cannot stage projects: {error}")
