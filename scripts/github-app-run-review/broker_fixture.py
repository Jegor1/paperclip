"""Offline broker contract fixture. This module never contacts GitHub or reads keys.

The trusted controller supplies one attested run per listening socket. A request
arriving on that socket cannot select another run by naming it in JSON.
"""

import json
import os
import socket
from dataclasses import dataclass
from typing import Callable


class RouteDenied(ValueError):
    pass


class FakeTokenLedger:
    """Offline lifecycle fixture; no real token or provider request exists."""

    def __init__(self) -> None:
        self._active: dict[str, str] = {}

    def issue(self, attested: "AttestedRun") -> str:
        token = f"fixture-token-{attested.run_id}-{len(self._active) + 1}"
        self._active[token] = attested.run_id
        return token

    def revoke_run(self, run_id: str) -> None:
        self._active = {token: owner for token, owner in self._active.items()
                        if owner != run_id}

    def valid(self, token: str) -> bool:
        return token in self._active


@dataclass(frozen=True)
class AttestedRun:
    run_id: str
    company_id: str
    agent_id: str
    repository: str
    app: str
    app_id: int
    installation_id: int
    permissions: dict[str, str]
    active: bool = True


def authorize(channel_id: str, request: object,
              server_attest: Callable[[str], AttestedRun | None]) -> AttestedRun:
    """Use the channel's server attestation, never a run ID or digest in input."""
    attested = server_attest(channel_id)
    if attested is None or not attested.active or attested.run_id != channel_id:
        raise RouteDenied("server run attestation unavailable")
    if not isinstance(request, dict) or set(request) != {
        "companyId", "agentId", "repository", "app", "appId", "installationId", "permissions"
    } or not isinstance(request["permissions"], dict):
        raise RouteDenied("exact route request required")
    if (request["companyId"] != attested.company_id or
            request["agentId"] != attested.agent_id or
            request["repository"] != attested.repository or
            request["app"] != attested.app or
            request["appId"] != attested.app_id or
            request["installationId"] != attested.installation_id or
            request["permissions"] != attested.permissions):
        raise RouteDenied("route differs from server attestation")
    return attested


def answer(channel_id: str, raw: bytes,
           server_attest: Callable[[str], AttestedRun | None],
           issue_fake_token: Callable[[AttestedRun], str]) -> bytes:
    try:
        if len(raw) > 4096:
            raise RouteDenied("request too large")
        request = json.loads(raw)
        attested = authorize(channel_id, request, server_attest)
        return json.dumps({"ok": True, "token": issue_fake_token(attested),
                           "brokerUid": os.geteuid()}).encode()
    except (RouteDenied, ValueError, TypeError, UnicodeError, OSError):
        return b'{"ok":false,"reason":"route_denied"}'


def attest_over_controller_socket(controller_fd: int, channel_id: str) -> AttestedRun | None:
    """Ask the controller for the run bound to this broker channel."""
    with socket.fromfd(controller_fd, socket.AF_UNIX, socket.SOCK_STREAM) as controller:
        controller.settimeout(2)
        controller.sendall(json.dumps({"channel": channel_id}).encode())
        raw = controller.recv(4096)
    data = json.loads(raw)
    if not isinstance(data, dict) or set(data) != {
        "run_id", "company_id", "agent_id", "repository", "app", "app_id",
        "installation_id", "permissions", "active"
    } or not isinstance(data["permissions"], dict):
        return None
    return AttestedRun(**data)


def serve_fd(channel_id: str, controller_fd: int, fake_token: str,
             *, max_requests: int = 4) -> None:
    """Accept on a controller-created socket passed on fd 0 to a separate UID."""
    listener = socket.socket(fileno=0)
    listener.settimeout(8)
    for _ in range(max_requests):
        try:
            connection, _ = listener.accept()
        except socket.timeout:
            break
        with connection:
            connection.settimeout(2)
            try:
                raw = connection.recv(4097)
                response = answer(channel_id, raw,
                                  lambda requested: attest_over_controller_socket(controller_fd, requested),
                                  lambda _: fake_token)
                connection.sendall(response)
            except (OSError, ValueError, TypeError):
                pass


if __name__ == "__main__":
    import sys
    channel = sys.argv[1]
    serve_fd(channel, 1, "fixture-token-" + channel, max_requests=3)
