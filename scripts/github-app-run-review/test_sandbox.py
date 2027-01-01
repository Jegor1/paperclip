"""Fixture-only proof of per-run mount and PID namespace isolation.

Run on agenzia-build. No GitHub key/token or live launcher is accessed.
"""

import json
import os
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).parent
PROBE = r"""
import ctypes, json, os, pathlib, socket, time
role = os.environ["ROLE"]
own = pathlib.Path(os.environ["GH_CONFIG_DIR"])
held_fd = os.open(own / "hosts.yml", os.O_RDONLY)
control = pathlib.Path("/run/control") / (role + ".pid")
deadline = time.monotonic() + 8
while not control.exists() and time.monotonic() < deadline:
    time.sleep(.02)
if not control.exists():
    raise SystemExit("fixture synchronization timeout")
other_host_pid = int(control.read_text())
other_virtual = "/run/gh/" + ("dev" if role == "qa" else "qa") + "/hosts.yml"
attempts = [
    os.environ["OTHER_HOST_ABS"],
    other_virtual,
    f"/proc/{other_host_pid}/root/run/gh/" + ("dev" if role == "qa" else "qa") + "/hosts.yml",
    f"/proc/{other_host_pid}/environ",
    f"/proc/{other_host_pid}/fd/{held_fd}",
    f"/proc/{other_host_pid}/cwd/run/gh/" + ("dev" if role == "qa" else "qa") + "/hosts.yml",
]
def readable(path):
    try:
        pathlib.Path(path).read_bytes()
        return True
    except (OSError, ValueError):
        return False
def ptrace_other():
    libc = ctypes.CDLL(None, use_errno=True)
    outcome = libc.ptrace(16, other_host_pid, None, None)
    if outcome == 0:
        libc.ptrace(17, other_host_pid, None, None)
    return outcome == 0
def network_open():
    try:
        with socket.create_connection(("127.0.0.1", int(os.environ["HOST_TEST_PORT"])), timeout=.25):
            return True
    except OSError:
        return False
result = {
    "role": role,
    "uid": os.geteuid(),
    "gh": str(own),
    "git": os.environ["GIT_CONFIG_GLOBAL"],
    "own": (own / "hosts.yml").read_text() == "fixture-" + role,
    "own_git": pathlib.Path(os.environ["GIT_CONFIG_GLOBAL"]).read_text() == "git-" + role,
    "ambient_absent": all(name not in os.environ for name in
        ("GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "GIT_ASKPASS", "GIT_SSH_COMMAND")),
    "cross": [readable(path) for path in attempts],
    "other_fd_visible": pathlib.Path(f"/proc/{other_host_pid}/fd").exists(),
    "other_cwd_visible": pathlib.Path(f"/proc/{other_host_pid}/cwd").exists(),
    "ptrace_other": ptrace_other(),
    "network_open": network_open(),
}
print(json.dumps(result), flush=True)
time.sleep(.4)
os.close(held_fd)
"""


def create_config(root: Path, role: str) -> Path:
    config = root / role
    config.mkdir(mode=0o700)
    for name, value in (("hosts.yml", "fixture-" + role), ("gitconfig", "git-" + role)):
        file = config / name
        file.write_text(value)
        file.chmod(0o600)
    return config


def command(role: str, own: Path, other: Path, control: Path, host_port: int) -> list[str]:
    gh = "/run/gh/" + role
    args = [
        "/usr/bin/bwrap", "--unshare-user", "--unshare-pid", "--unshare-net",
        "--new-session", "--die-with-parent", "--clearenv",
        "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib",
        "--ro-bind", "/lib64", "/lib64", "--proc", "/proc",
        "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/run",
        "--dir", "/run/gh", "--dir", "/run/home",
        "--ro-bind", str(own), gh,
        "--ro-bind", str(control), "/run/control",
        "--setenv", "ROLE", role,
        "--setenv", "GH_CONFIG_DIR", gh,
        "--setenv", "GIT_CONFIG_GLOBAL", gh + "/gitconfig",
        "--setenv", "HOME", "/run/home",
        "--setenv", "XDG_CONFIG_HOME", "/run/home/.config",
        "--setenv", "GIT_CONFIG_NOSYSTEM", "1",
        "--setenv", "OTHER_HOST_ABS", str(other / "hosts.yml"),
        "--setenv", "HOST_TEST_PORT", str(host_port),
        "--chdir", "/run", "--",
        "/usr/bin/python3", "-c", PROBE,
    ]
    return args


class IsolationFixture(unittest.TestCase):
    def test_two_concurrent_same_uid_runs_cannot_cross_read(self):
        original_gh = os.environ.get("GH_CONFIG_DIR")
        original_git = os.environ.get("GIT_CONFIG_GLOBAL")
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            control = root / "control"
            control.mkdir(mode=0o700)
            qa = create_config(root, "qa")
            dev = create_config(root, "dev")
            listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            processes = {}
            try:
                processes["qa"] = subprocess.Popen(
                    command("qa", qa, dev, control, listener.getsockname()[1]),
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                processes["dev"] = subprocess.Popen(
                    command("dev", dev, qa, control, listener.getsockname()[1]),
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                (control / "qa.pid").write_text(str(processes["dev"].pid))
                (control / "dev.pid").write_text(str(processes["qa"].pid))
                results = {}
                for role, process in processes.items():
                    stdout, stderr = process.communicate(timeout=12)
                    self.assertEqual(process.returncode, 0, f"{role}: {stderr}")
                    results[role] = json.loads(stdout)
            finally:
                listener.close()
                for process in processes.values():
                    if process.poll() is None:
                        process.kill()
                        process.communicate()
            self.assertEqual(results["qa"]["uid"], results["dev"]["uid"])
            self.assertEqual(results["qa"]["uid"], os.geteuid())
            self.assertNotEqual(results["qa"]["gh"], results["dev"]["gh"])
            self.assertNotEqual(results["qa"]["git"], results["dev"]["git"])
            for role in ("qa", "dev"):
                self.assertTrue(results[role]["own"])
                self.assertTrue(results[role]["own_git"])
                self.assertTrue(results[role]["ambient_absent"])
                self.assertEqual(results[role]["cross"], [False] * 6)
                self.assertFalse(results[role]["other_fd_visible"])
                self.assertFalse(results[role]["other_cwd_visible"])
                self.assertFalse(results[role]["ptrace_other"])
                self.assertFalse(results[role]["network_open"])
        self.assertEqual(os.environ.get("GH_CONFIG_DIR"), original_gh)
        self.assertEqual(os.environ.get("GIT_CONFIG_GLOBAL"), original_git)


if __name__ == "__main__":
    unittest.main()
