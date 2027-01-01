"""Offline route and socket boundary proof. Run only on agenzia-build."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from dataclasses import asdict
from pathlib import Path

import broker_fixture as broker
import launch_sandbox as launcher
from test_launcher import fixture


ROOT = Path(__file__).parent
PROBE = r"""
import json, os, socket
from pathlib import Path
role = Path('/workspace/role').read_text()
own = {'qa': ('fixture-company', 'fixture-qa', 'Example/notetaker', 'agenzia-qa', 101, 201, {'actions':'read','checks':'read'}),
       'dev': ('fixture-company', 'fixture-dev', 'Example/paperclip', 'agenzia-dev', 102, 202, {'contents':'write'})}[role]
other = {'qa': ('fixture-company', 'fixture-dev', 'Example/paperclip', 'agenzia-dev', 102, 202, {'contents':'write'}),
         'dev': ('fixture-company', 'fixture-qa', 'Example/notetaker', 'agenzia-qa', 101, 201, {'actions':'read','checks':'read'})}[role]
def request(route, extra=None):
    keys = ('companyId', 'agentId', 'repository', 'app', 'appId', 'installationId', 'permissions')
    payload = dict(zip(keys, route))
    if extra: payload.update(extra)
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(os.environ['PAPERCLIP_APP_BROKER_SOCKET'])
        client.sendall(json.dumps(payload).encode())
        return json.loads(client.recv(4096))
def can_connect(path):
    try:
        with socket.socket(socket.AF_UNIX) as client: client.connect(path)
        return True
    except OSError: return False
result = {'own': request(own), 'other': request(other),
          'forged': request(other, {'runId': 'other', 'digest': 'invented'}),
          'other_absolute': can_connect(Path('/workspace/other_abs').read_text()),
          'other_virtual': can_connect('/run/gh/' + ('dev' if role == 'qa' else 'qa') + '/broker.sock')}
print(json.dumps(result), flush=True)
"""


class BrokerFixture(unittest.TestCase):
    def test_fake_token_is_revoked_when_controller_closes_run(self):
        ledger = broker.FakeTokenLedger()
        attested = broker.AttestedRun('qa', 'fixture-company', 'fixture-qa',
                                      'Example/notetaker', 'agenzia-qa', 101, 201,
                                      {'actions': 'read'})
        route = {'companyId': 'fixture-company', 'agentId': 'fixture-qa',
                 'repository': 'Example/notetaker', 'app': 'agenzia-qa',
                 'appId': 101, 'installationId': 201,
                 'permissions': {'actions': 'read'}}
        active = True
        def server(_):
            return attested if active else None
        response = json.loads(broker.answer('qa', json.dumps(route).encode(), server, ledger.issue))
        self.assertTrue(response['ok'])
        self.assertTrue(ledger.valid(response['token']))
        active = False
        ledger.revoke_run('qa')
        self.assertFalse(ledger.valid(response['token']))
        self.assertFalse(json.loads(broker.answer('qa', json.dumps(route).encode(), server, ledger.issue))['ok'])

    def test_inactive_or_malformed_server_attestation_denies_before_token(self):
        route = {'companyId': 'fixture-company', 'agentId': 'fixture-qa',
                 'repository': 'Example/notetaker', 'app': 'agenzia-qa',
                 'appId': 101, 'installationId': 201,
                 'permissions': {'actions': 'read'}}
        issued = []
        def issue(_):
            issued.append(True)
            return 'fixture-token'
        for attestation in [None,
                            broker.AttestedRun('other-run', 'fixture-company', 'fixture-qa',
                                               'Example/notetaker', 'agenzia-qa', 101, 201,
                                               {'actions': 'read'}),
                            broker.AttestedRun('qa', 'fixture-company', 'fixture-qa',
                                               'Example/notetaker', 'agenzia-qa', 101, 201,
                                               {'actions': 'read'}, active=False)]:
            response = broker.answer('qa', json.dumps(route).encode(), lambda _: attestation, issue)
            self.assertFalse(json.loads(response)['ok'])
        self.assertEqual(issued, [])

    def test_attestation_precedes_issuance_and_ignores_agent_run_ids(self):
        attested = broker.AttestedRun('qa', 'fixture-company', 'fixture-qa', 'Example/notetaker', 'agenzia-qa',
                                      101, 201, {'actions': 'read', 'checks': 'read'})
        calls = []
        def server(channel):
            calls.append(channel)
            return attested if channel == 'qa' else None
        def issue(_):
            calls.append('issued')
            return 'fixture-qa'
        correct = {'companyId': 'fixture-company', 'agentId': 'fixture-qa',
                   'repository': 'Example/notetaker', 'app': 'agenzia-qa',
                   'appId': 101, 'installationId': 201,
                   'permissions': {'actions': 'read', 'checks': 'read'}}
        for channel, request in [('dev', correct), ('qa', {**correct, 'digest': 'invented'}),
                                 ('qa', {**correct, 'installationId': 202}),
                                 ('qa', {**correct, 'agentId': 'same-name-other-agent'}),
                                 ('qa', {**correct, 'companyId': 'other-company'})]:
            self.assertFalse(json.loads(broker.answer(channel, json.dumps(request).encode(), server, issue))['ok'])
        self.assertEqual(calls, ['dev', 'qa', 'qa', 'qa', 'qa'])
        self.assertEqual(json.loads(broker.answer('qa', json.dumps(correct).encode(), server, issue))['token'], 'fixture-qa')
        self.assertEqual(calls[-2:], ['qa', 'issued'])

    def test_two_same_uid_runs_use_only_their_distinct_uid_broker_socket(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as temporary:
            root = Path(temporary)
            routes = {
                'qa': broker.AttestedRun('qa', 'fixture-company', 'fixture-qa', 'Example/notetaker', 'agenzia-qa',
                                         101, 201, {'actions':'read','checks':'read'}),
                'dev': broker.AttestedRun('dev', 'fixture-company', 'fixture-dev', 'Example/paperclip', 'agenzia-dev',
                                          102, 202, {'contents':'write'}),
            }
            brokers, agents, listeners, controllers, threads = {}, {}, {}, {}, {}
            attestations = []
            def serve_controller(connection, role):
                with connection:
                    connection.settimeout(8)
                    for _ in range(3):
                        raw = connection.recv(4096)
                        if not raw:
                            break
                        query = json.loads(raw)
                        channel = query.get('channel')
                        attestations.append((role, channel))
                        attested = routes.get(role) if channel == role else None
                        connection.sendall(json.dumps(asdict(attested) if attested else None).encode())
            try:
                for role, other in [('qa', 'dev'), ('dev', 'qa')]:
                    config, workspace = fixture(root, role, other)
                    (config / 'broker.sock').unlink()
                    listener = socket.socket(socket.AF_UNIX)
                    listener.bind(str(config / 'broker.sock'))
                    listener.listen(4)
                    listeners[role] = listener
                    (workspace / 'probe.py').write_text(PROBE)
                    (workspace / 'other_abs').write_text(str(root / ('config-' + other) / 'broker.sock'))
                    source = (ROOT / 'broker_fixture.py').read_text()
                    controller, broker_channel = socket.socketpair()
                    controllers[role] = controller
                    threads[role] = threading.Thread(target=serve_controller, args=(controller, role), daemon=True)
                    threads[role].start()
                    brokers[role] = subprocess.Popen([
                        'sudo', '-n', '-u', 'nobody', sys.executable, '-c', source,
                        role,
                    ], stdin=listener, stdout=broker_channel, stderr=subprocess.PIPE,
                        env={'PATH': '/usr/bin:/bin', 'PYTHONUNBUFFERED': '1'}, text=True)
                    broker_channel.close()
                    agents[role] = launcher.launch(launcher.RunRoute(role, routes[role].repository, routes[role].app),
                                                  workspace, config, ['/usr/bin/python3', '/workspace/probe.py'],
                                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                for role in routes:
                    stdout, stderr = agents[role].communicate(timeout=12)
                    self.assertEqual(agents[role].returncode, 0, f'{role}: {stderr}')
                    result = json.loads(stdout)
                    self.assertTrue(result['own']['ok'], f'{role}: {result}; attestations={attestations}')
                    self.assertEqual(result['own']['token'], 'fixture-token-' + role)
                    self.assertEqual(result['own']['brokerUid'], 65534)
                    self.assertFalse(result['other']['ok'])
                    self.assertFalse(result['forged']['ok'])
                    self.assertFalse(result['other_absolute'])
                    self.assertFalse(result['other_virtual'])
                for role in routes:
                    _, stderr = brokers[role].communicate(timeout=12)
                    self.assertEqual(brokers[role].returncode, 0, f'{role} broker: {stderr}')
                for thread in threads.values(): thread.join(timeout=3)
                self.assertEqual(len(attestations), 6)
                self.assertTrue(all(role == channel for role, channel in attestations))
            finally:
                for process in [*agents.values(), *brokers.values()]:
                    if process.poll() is None:
                        process.kill()
                        process.communicate()
                for listener in listeners.values(): listener.close()
                for controller in controllers.values(): controller.close()


if __name__ == '__main__':
    unittest.main()
