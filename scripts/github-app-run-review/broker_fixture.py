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


@dataclass(frozen=True)
class AttestedRun:
    run_id: str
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
        "repository", "app", "appId", "installationId", "permissions"
    } or not isinstance(request["permissions"], dict):
        raise RouteDenied("exact route request required")
    if (request["repository"] != attested.repository or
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
    except (RouteDenied, ValueError, TypeError, UnicodeError):
        return b'{"ok":false,"reason":"route_denied"}'


def serve_fd(channel_id: str, attestation: AttestedRun, fake_token: str,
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
                                  lambda requested: attestation if requested == channel_id else None,
                                  lambda _: fake_token)
                connection.sendall(response)
            except OSError:
                pass


if __name__ == "__main__":
    import sys
    channel, payload = sys.argv[1:3]
    data = json.loads(payload)
    serve_fd(channel, AttestedRun(**data), "fixture-token-" + channel, max_requests=3)
