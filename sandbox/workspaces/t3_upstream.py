"""Resolve one GitHub branch for the Linux catalog and the private session CLI."""
import os
import re
import subprocess as sp
from time import monotonic

FRESH = ("verified", "rewritten")
HTTPS = ("-c", "http.followRedirects=false", "-c", "http.sslVerify=true")


def git(repo, *args, optional=False, network=False, data=None, deadline=None):
    if os.getuid() != 1000:
        raise PermissionError("Git requires the Linux owner")
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME="/Users/jakub", USER="jakub",
               GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="https" if network else "file",
               GIT_NO_REPLACE_OBJECTS="1", LC_ALL="C")
    if not network:
        env.update(GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")
    timeout = 110 if deadline is None else deadline - monotonic()
    if timeout <= 0:
        raise sp.TimeoutExpired("git", 0)
    result = sp.run(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                     "-c", "core.askPass=/bin/false", *args], cwd=repo, env=env, input=data,
                    capture_output=True, timeout=timeout, check=not optional)
    if result.returncode == 0:
        return os.fsdecode(result.stdout).rstrip("\n")


def current_branch(repo):
    ref = git(repo, "symbolic-ref", "-q", "--no-recurse", "HEAD", optional=True)
    if ref and ref.startswith("refs/heads/") and not git(
            repo, "symbolic-ref", "-q", "--no-recurse", ref, optional=True):
        return ref.removeprefix("refs/heads/")


def origin_url(repo):
    return git(repo, "config", "--local", "--no-includes", "--get-all", "remote.origin.url", optional=True)


def origin(repo):
    match = re.fullmatch(r"(?:(?:https://|ssh://git@)github\.com/|git@github\.com:)([\w.-]+/[\w.-]+)/?",
                         origin_url(repo) or "", re.ASCII)
    if match and not {".", ".."}.intersection(match[1].split("/")):
        return "https://github.com/" + match[1]


def advertised(repo, url, ref, deadline):
    try:
        refs = git(repo, *HTTPS, "ls-remote", "--refs", "--exit-code", url, ref,
                   network=True, deadline=deadline)
    except sp.CalledProcessError as error:
        if error.returncode == 2:
            return None
        raise
    # ls-remote patterns can also match a suffix of another ref.
    for line in refs.split("\n"):
        oid, name = line.split("\t")
        if name == ref:
            if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", oid):
                raise ValueError("Invalid remote commit")
            return oid


def resolve(repo, url, branch, *, timeout=16):
    tracking = "refs/remotes/origin/" + branch
    unavailable = ("unavailable", None)
    if branch == "HEAD" or git(repo, "symbolic-ref", "-q", "--no-recurse", tracking, optional=True):
        return unavailable
    old = git(repo, "show-ref", "--verify", "--hash", tracking, optional=True)
    if old and git(repo, "cat-file", "-t", old, optional=True) != "commit":
        return unavailable
    offline = ("offline-cache", old) if old else unavailable
    # One budget for the advertisement and download. Interactive checks can wait longer.
    deadline = monotonic() + timeout
    try:
        if git(repo, "ls-remote", "--get-url", url, network=True, deadline=deadline) != url:
            return "unavailable", old
        try:
            tip = advertised(repo, url, "refs/heads/" + branch, deadline)
        except sp.SubprocessError:
            return offline
        if not tip:
            return "missing-branch", old
        if tip == old:
            return "verified", tip
        kind = git(repo, "cat-file", "-t", tip, optional=True)
        if not kind:
            # Download objects only. Never let a refmap or a symref choose the destination.
            try:
                git(repo, *HTTPS, "fetch", "--refmap=", "--no-prune", "--no-prune-tags", "--no-tags",
                    "--no-recurse-submodules", "--no-auto-maintenance", "--no-write-fetch-head",
                    url, tip, network=True, deadline=deadline)
            except sp.SubprocessError:
                return offline
            kind = git(repo, "cat-file", "-t", tip)
        if kind != "commit":
            return "unavailable", old
        status = "verified"
        if old:
            try:
                git(repo, "merge-base", "--is-ancestor", old, tip)
            except sp.CalledProcessError as error:
                if error.returncode != 1:
                    raise
                status = "rewritten"
        # A concurrent fetch can win the compare-and-swap. Never overwrite its
        # value or discard the exact commit we just verified on the remote.
        git(repo, "update-ref", "--no-deref", tracking, tip, old or "", optional=True)
        return status, tip
    except (ValueError, sp.SubprocessError):
        return "unavailable", old
