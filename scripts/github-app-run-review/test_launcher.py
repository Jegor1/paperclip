"""Fixture-only tests of the review-only Bubblewrap launcher API and CLI."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import launch_sandbox as launcher


ROOT = Path(__file__).parent
PROBE = r"""
import ctypes, json, os, pathlib, socket, time
role = pathlib.Path("/workspace/role").read_text()
other = "dev" if role == "qa" else "qa"
deadline = time.monotonic() + 8
pid_file = pathlib.Path("/workspace/other.pid")
while not pid_file.exists() and time.monotonic() < deadline:
    time.sleep(.02)
if not pid_file.exists():
    raise SystemExit("fixture synchronization timeout")
other_host_pid = int(pid_file.read_text())
gh = pathlib.Path(os.environ["GH_CONFIG_DIR"])
git = pathlib.Path(os.environ["GIT_CONFIG_GLOBAL"])
paths = [
    pathlib.Path("/workspace/other_abs").read_text(),
    pathlib.Path("/workspace/other_workspace_abs").read_text(),
    f"/run/gh/{other}/hosts.yml",
    f"/proc/{other_host_pid}/root/run/gh/{other}/hosts.yml",
    f"/proc/{other_host_pid}/environ",
    f"/proc/{other_host_pid}/fd",
    f"/proc/{other_host_pid}/cwd/role",
]
def readable(path):
    try:
        pathlib.Path(path).read_bytes()
        return True
    except (OSError, ValueError):
        return False
try:
    with (gh / "hosts.yml").open("a") as token_file:
        token_file.write("should-not-write")
    own_write_denied = False
except OSError:
    own_write_denied = True
ptrace_denied = ctypes.CDLL(None, use_errno=True).ptrace(16, other_host_pid, None, None) == -1
try:
    with socket.create_connection(("127.0.0.1", int(pathlib.Path("/workspace/host-port").read_text())), timeout=.5):
        direct_tcp_denied = False
except OSError:
    direct_tcp_denied = True
try:
    client = socket.socket(socket.AF_UNIX)
    client.connect(f"/run/gh/{other}/broker.sock")
    cross_socket_denied = False
except OSError:
    cross_socket_denied = True
finally:
    client.close()
print(json.dumps({
    "role": role,
    "uid": os.geteuid(),
    "repo": os.environ["PAPERCLIP_RUN_REPOSITORY"],
    "app": os.environ["PAPERCLIP_GITHUB_APP"],
    "gh": str(gh),
    "git": str(git),
    "own": (gh / "hosts.yml").read_text() == "fixture-" + role,
    "own_git": git.read_text() == "git-" + role,
    "own_write_denied": own_write_denied,
    "cross": [readable(path) for path in paths],
    "ptrace_denied": ptrace_denied,
    "direct_tcp_denied": direct_tcp_denied,
    "cross_socket_denied": cross_socket_denied,
    "ambient_absent": all(name not in os.environ for name in
        ("GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "GIT_ASKPASS", "GIT_SSH_COMMAND")),
}), flush=True)
"""


def fixture(root: Path, role: str, other: str) -> tuple[Path, Path]:
    config = root / ("config-" + role)
    config.mkdir(mode=0o700)
    for name, value in (("hosts.yml", "fixture-" + role), ("gitconfig", "git-" + role)):
        file = config / name
        file.write_text(value)
        file.chmod(0o600)
    repository, app = {
        "qa": ("Example/notetaker", "agenzia-qa"),
        "dev": ("Example/paperclip", "agenzia-dev"),
    }[role]
    scope = config / "scope.json"
    scope.write_text(json.dumps({"runId": role, "repository": repository, "app": app}))
    scope.chmod(0o600)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(config / "broker.sock"))
    workspace = root / ("workspace-" + role)
    workspace.mkdir(mode=0o700)
    (workspace / "probe.py").write_text(PROBE)
    (workspace / "role").write_text(role)
    (workspace / "other_abs").write_text(str(root / ("config-" + other) / "hosts.yml"))
    (workspace / "other_workspace_abs").write_text(str(root / ("workspace-" + other) / "role"))
    return config, workspace


class LauncherFixture(unittest.TestCase):
    def test_unconfined_same_uid_process_still_reads_host_fixture_paths(self):
        # Negative proof: a namespace alone cannot protect host-owned files
        # from a second process that retains the same host UID.
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            qa_config, qa_workspace = fixture(root, "qa", "dev")
            dev_config, dev_workspace = fixture(root, "dev", "qa")
            probe = subprocess.run(['/usr/bin/python3', '-c',
                'import pathlib,sys; print("|".join(pathlib.Path(p).read_text() for p in sys.argv[1:]))',
                str(qa_config / 'hosts.yml'), str(dev_config / 'hosts.yml'),
                str(qa_workspace / 'role'), str(dev_workspace / 'role')],
                capture_output=True, text=True, check=True)
            self.assertEqual(probe.stdout.strip(), 'fixture-qa|fixture-dev|qa|dev')
            broker_path = qa_config / 'broker.sock'
            broker_path.unlink()
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(broker_path))
                listener.listen(1)
                probe = subprocess.run(['/usr/bin/python3', '-c',
                    'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); print("connected")',
                    str(broker_path)], capture_output=True, text=True, check=True)
                self.assertEqual(probe.stdout.strip(), 'connected')

    def test_two_concurrent_cli_runs_isolate_config_and_workspace(self):
        original_gh = os.environ.get("GH_CONFIG_DIR")
        original_git = os.environ.get("GIT_CONFIG_GLOBAL")
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            qa_config, qa_workspace = fixture(root, "qa", "dev")
            dev_config, dev_workspace = fixture(root, "dev", "qa")
            host_listener = socket.socket(socket.AF_INET)
            host_listener.bind(("127.0.0.1", 0))
            host_listener.listen(2)
            for workspace in (qa_workspace, dev_workspace):
                (workspace / "host-port").write_text(str(host_listener.getsockname()[1]))
            roles = {
                "qa": ("Example/notetaker", "agenzia-qa", qa_config, qa_workspace),
                "dev": ("Example/paperclip", "agenzia-dev", dev_config, dev_workspace),
            }
            processes = {}
            try:
                # The wrapper itself inherits dummy host credentials. Its child
                # must still receive only the selected per-run config.
                with patch.dict(os.environ, {
                    "GH_TOKEN": "fixture-host-token",
                    "GIT_CONFIG_GLOBAL": "/fixture/host/gitconfig",
                    "SSH_AUTH_SOCK": "/fixture/host/socket",
                }):
                    for role, (repository, app, config, workspace) in roles.items():
                        processes[role] = subprocess.Popen([
                            sys.executable, str(ROOT / "launch_sandbox.py"),
                            "--run-id", role,
                            "--repository", repository,
                            "--app", app,
                            "--workspace", str(workspace),
                            "--config-dir", str(config),
                            "--", "/usr/bin/python3", "/workspace/probe.py",
                        ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    (qa_workspace / "other.pid").write_text(str(processes["dev"].pid))
                    (dev_workspace / "other.pid").write_text(str(processes["qa"].pid))
                    results = {}
                    for role, process in processes.items():
                        stdout, stderr = process.communicate(timeout=12)
                        self.assertEqual(process.returncode, 0, f"{role}: {stderr}")
                        results[role] = json.loads(stdout)
            finally:
                for process in processes.values():
                    if process.poll() is None:
                        process.kill()
                        process.communicate()
            self.assertEqual(results["qa"]["uid"], results["dev"]["uid"])
            self.assertEqual(results["qa"]["uid"], os.geteuid())
            self.assertNotEqual(results["qa"]["gh"], results["dev"]["gh"])
            self.assertNotEqual(results["qa"]["git"], results["dev"]["git"])
            for role, (repository, app, _config, _workspace) in roles.items():
                result = results[role]
                self.assertEqual((result["repo"], result["app"]), (repository, app))
                self.assertTrue(result["own"])
                self.assertTrue(result["own_git"])
                self.assertTrue(result["own_write_denied"])
                self.assertTrue(result["ambient_absent"])
                self.assertEqual(result["cross"], [False] * 7)
                self.assertTrue(result["ptrace_denied"])
                self.assertTrue(result["direct_tcp_denied"])
                self.assertTrue(result["cross_socket_denied"])
            host_listener.close()
        self.assertEqual(os.environ.get("GH_CONFIG_DIR"), original_gh)
        self.assertEqual(os.environ.get("GIT_CONFIG_GLOBAL"), original_git)

    def test_missing_bwrap_fails_before_child(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            config, workspace = fixture(root, "qa", "dev")
            with patch.object(launcher.subprocess, "Popen", side_effect=AssertionError("child started")):
                with self.assertRaisesRegex(launcher.SandboxUnavailable, "Bubblewrap"):
                    launcher.launch(
                        launcher.RunRoute("qa", "Example/notetaker", "agenzia-qa"),
                        workspace, config, ["/usr/bin/python3"],
                        bwrap_path=root / "missing-bwrap",
                    )

    def test_invalid_route_and_config_fail_before_child(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            config, workspace = fixture(root, "qa", "dev")
            with patch.object(launcher.subprocess, "Popen", side_effect=AssertionError("child started")):
                for route in (
                    launcher.RunRoute("../dev", "Example/notetaker", "agenzia-qa"),
                    launcher.RunRoute("qa", "Example/notetaker/extra", "agenzia-qa"),
                    launcher.RunRoute("qa", "Example/notetaker", "../dev"),
                ):
                    with self.subTest(route=route):
                        with self.assertRaises(launcher.SandboxUnavailable):
                            launcher.launch(route, workspace, config, ["/usr/bin/python3"])
                (config / "hosts.yml").unlink()
                with self.assertRaisesRegex(launcher.SandboxUnavailable, "incomplete"):
                    launcher.launch(
                        launcher.RunRoute("qa", "Example/notetaker", "agenzia-qa"),
                        workspace, config, ["/usr/bin/python3"],
                    )

    def test_wrong_token_route_cannot_be_mounted(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            dev_config, dev_workspace = fixture(root, "dev", "qa")
            with patch.object(launcher.subprocess, "Popen", side_effect=AssertionError("child started")):
                with self.assertRaisesRegex(launcher.SandboxUnavailable, "does not match"):
                    launcher.launch(
                        launcher.RunRoute("qa", "Example/notetaker", "agenzia-qa"),
                        dev_workspace, dev_config, ["/usr/bin/python3"],
                    )


if __name__ == "__main__":
    unittest.main()
