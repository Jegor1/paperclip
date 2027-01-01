#!/usr/bin/env python3
"""Review-only per-run Bubblewrap launcher. Trusted controller input only.

The repository/App route must already have been validated by the controller
before this function is called. No real credential or live launcher is touched.
"""

import argparse
import json
import os
import re
import stat
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


SEGMENT = re.compile(r"^[A-Za-z0-9_.-]+$")
RUN_ID = re.compile(r"^[A-Za-z0-9_-]+$")
SYSTEM_BINDS = (("/usr", "/usr"), ("/lib", "/lib"), ("/lib64", "/lib64"))


class SandboxUnavailable(RuntimeError):
    """A missing or invalid boundary prevents this run from starting."""


@dataclass(frozen=True)
class RunRoute:
    run_id: str
    repository: str
    app: str


def _validate_route(route: RunRoute) -> None:
    if not isinstance(route, RunRoute) or not RUN_ID.fullmatch(route.run_id):
        raise SandboxUnavailable("run identity is missing or invalid")
    parts = route.repository.split("/") if isinstance(route.repository, str) else []
    if len(parts) != 2 or any(not SEGMENT.fullmatch(part) or part in (".", "..") for part in parts):
        raise SandboxUnavailable("exact repository identity is missing or invalid")
    if not isinstance(route.app, str) or not SEGMENT.fullmatch(route.app) or route.app in (".", ".."):
        raise SandboxUnavailable("App identity is missing or invalid")


def _directory(path: Path, label: str) -> Path:
    if not path.is_absolute() or path.is_symlink() or not path.is_dir():
        raise SandboxUnavailable(f"{label} directory is missing or invalid")
    return path.resolve(strict=True)


def build_command(
    route: RunRoute,
    workspace: Path,
    config_dir: Path,
    child_argv: list[str],
    *,
    bwrap_path: Path = Path("/usr/bin/bwrap"),
) -> list[str]:
    """Build a command with only this run's workspace and config mounted."""
    _validate_route(route)
    if not child_argv or any(not isinstance(arg, str) or "\x00" in arg for arg in child_argv):
        raise SandboxUnavailable("child command is missing or invalid")
    workspace = _directory(workspace, "workspace")
    config_dir = _directory(config_dir, "GitHub config")
    if workspace == config_dir or workspace in config_dir.parents or config_dir in workspace.parents:
        raise SandboxUnavailable("workspace and GitHub config must be separate")
    for name in ("hosts.yml", "gitconfig"):
        file = config_dir / name
        if file.is_symlink() or not file.is_file() or not stat.S_ISREG(file.stat().st_mode):
            raise SandboxUnavailable("scoped GitHub config is incomplete")
    scope_file = config_dir / "scope.json"
    if scope_file.is_symlink() or not scope_file.is_file():
        raise SandboxUnavailable("scoped GitHub config is incomplete")
    try:
        scope = json.loads(scope_file.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise SandboxUnavailable("scoped GitHub route metadata is invalid") from error
    if scope != {"runId": route.run_id, "repository": route.repository, "app": route.app}:
        raise SandboxUnavailable("scoped GitHub route does not match this run")
    broker_socket = config_dir / "broker.sock"
    if broker_socket.is_symlink() or not broker_socket.exists() or not stat.S_ISSOCK(broker_socket.stat().st_mode):
        raise SandboxUnavailable("scoped broker socket is unavailable")
    if not bwrap_path.is_absolute() or not bwrap_path.is_file() or not os.access(bwrap_path, os.X_OK):
        raise SandboxUnavailable("Bubblewrap is unavailable")
    virtual_config = "/run/gh/" + route.run_id
    args = [
        str(bwrap_path), "--unshare-user", "--unshare-pid", "--unshare-net",
        "--new-session", "--die-with-parent", "--clearenv",
    ]
    for source, target in SYSTEM_BINDS:
        if not Path(source).exists():
            raise SandboxUnavailable("required runtime mount is missing")
        args.extend(("--ro-bind", source, target))
    args.extend((
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--dir", "/run", "--dir", "/run/gh", "--dir", "/run/home",
        "--dir", "/workspace",
        "--ro-bind", str(config_dir), virtual_config,
        "--bind", str(workspace), "/workspace",
        "--setenv", "PAPERCLIP_RUN_ID", route.run_id,
        "--setenv", "PAPERCLIP_RUN_REPOSITORY", route.repository,
        "--setenv", "PAPERCLIP_GITHUB_APP", route.app,
        "--setenv", "GH_CONFIG_DIR", virtual_config,
        "--setenv", "PAPERCLIP_APP_BROKER_SOCKET", virtual_config + "/broker.sock",
        "--setenv", "GIT_CONFIG_GLOBAL", virtual_config + "/gitconfig",
        "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
        "--setenv", "GIT_TERMINAL_PROMPT", "0",
        "--setenv", "GH_PROMPT_DISABLED", "1",
        "--setenv", "HOME", "/run/home",
        "--setenv", "XDG_CONFIG_HOME", "/run/home/.config",
        "--setenv", "XDG_CACHE_HOME", "/run/home/.cache",
        "--chdir", "/workspace", "--",
    ))
    args.extend(child_argv)
    return args


def launch(
    route: RunRoute,
    workspace: Path,
    config_dir: Path,
    child_argv: list[str],
    *,
    bwrap_path: Path = Path("/usr/bin/bwrap"),
    stdin=subprocess.DEVNULL,
    stdout=None,
    stderr=None,
    text: bool = False,
) -> subprocess.Popen:
    """Start one confined child; never mutate or forward the host environment."""
    command = build_command(route, workspace, config_dir, child_argv, bwrap_path=bwrap_path)
    return subprocess.Popen(
        command, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
        stdin=stdin, stdout=stdout, stderr=stderr, text=text,
        close_fds=True, pass_fds=(),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--app", required=True)
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--config-dir", type=Path, required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    try:
        child = launch(RunRoute(args.run_id, args.repository, args.app),
                       args.workspace, args.config_dir, command)
    except SandboxUnavailable as error:
        print(f"sandbox unavailable: {error}", file=sys.stderr)
        return 78
    return child.wait()


if __name__ == "__main__":
    raise SystemExit(main())
