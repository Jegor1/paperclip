# Per-run sandbox and broker fixture — AGE-14788

## Result

On agenzia-build, Bubblewrap 0.11.1 is already installed. The review-only
`launch_sandbox.py` API/CLI takes an already validated route plus a per-run
workspace and config directory. It verifies non-secret `scope.json` metadata
(`runId`, repository, App), checks that `hosts.yml` and `gitconfig` are
regular files, requires the selected run's Unix broker socket, and fails before starting the child when Bubblewrap, the route,
or the scoped config is invalid. The wrapper itself passes a clean environment
to Bubblewrap, which clears it again before the child.

The CLI fixture started two concurrent processes under host UID 1001. Each
received a different `GH_CONFIG_DIR` and `GIT_CONFIG_GLOBAL`, could read only
its own fake `hosts.yml` and `gitconfig`, and could not read the other
process's fake token or workspace through a host absolute path, the other
virtual mount path, or `/proc/<other-host-pid>/root`, `environ`, `fd` and `cwd`.
`ptrace` against the sibling and direct TCP to a host loopback listener were
denied. Its own config mount was read-only. The
parent process's environment was unchanged. No credential, GitHub service, or
live launcher was accessed.

`broker_fixture.py` takes the run's identity from the controller-bound socket,
asks the controller fixture over a private inherited socket for the route, and checks stable company/agent IDs,
repository, App, App ID, installation ID and permissions before issuing a fake token. An inactive or malformed
attestation is denied before issuance. A fixture ledger invalidates a previously
issued fake token when the controller closes the run. A run ID
or digest in agent input is refused. The socket test starts the brokers under
UID 65534, outside the two UID 1001 sandboxes; each sandbox can contact only
its own mounted socket and gets only its own fake token.

The review manifest's `agents` entries use `{ "company_id": "<stable company ID>",
"agent_id": "<stable agent ID>" }`. Display names and the older string entries
are rejected. This manifest contains route metadata only; it is not an App key.

Command run on agenzia-build:

```sh
cd /home/agenzia/polmone/AGE-14788-review-v4
python3 -m unittest -q test_launcher.py test_sandbox.py test_broker.py
```

Result after stable-ID attestation, fake-token revocation and negative host-access checks: 10/10 tests passed in 1.953 seconds on the agenzia-build host. One passing test proves the current host boundary gap by showing that an unconfined same-UID process can read both runs' fake files and connect to a host-path broker socket. Nested Bubblewrap cannot create user namespaces inside `su-build`; that container run failed 3 sandbox tests for this environmental reason. `id -u` reported 1001;
`/proc/sys/kernel/unprivileged_userns_clone` reported 1.

## Boundary used in the fixture

- Bubblewrap creates private mount, user, PID and network namespaces.
- Only the selected fake config directory is mounted read-only at a path
  specific to that run. Only the selected workspace is mounted writable.
  Neither the host home nor the other config/workspace directory is mounted.
- The fixture controller supplies `scope.json` beside each per-run fake config; the
  launcher rejects a config whose metadata names a different run, repository
  or App before it spawns a child.
- The process receives a clean environment, a new HOME/XDG path, its own
procfs, and no SSH socket or ambient GitHub credential variables.

## Production constraints

This proves the wrapper and isolation mechanism on agenzia-build with fake
files, not a Paperclip launcher integration or a production host guarantee.
The controller
must choose the authoritative repository and route **before** any clone,
`resolveGitAuth`, credential read, or network access. The trusted broker
outside the sandbox must create `scope.json` and mount or deliver only that
route's token. Every agent
process must enter the sandbox before it can read host paths, and launch must
fail closed if Bubblewrap/user namespaces or the required mounts cannot be
established. Never bind the host home, host procfs, SSH socket, secrets directory,
or sibling run mounts into an agent sandbox.

The broker receives attestation over a private controller socket inherited at
launch; the agent request cannot supply the attested identity. The controller
is a test fixture, not yet the Paperclip server's authenticated run lookup,
and the fixture emits only
fake tokens. The wrapper is not yet wired to every Paperclip adapter launch.
These are release blockers, even though the offline socket and UID checks pass.

The fixture's broad read-only `/usr` and library mounts are sufficient for
Python test execution; production runtime mounts and a scoped Paperclip API
channel require their own review. The fixture denies agent network with
`--unshare-net`; a real broker channel must be designed separately.
The host controller and an unconfined same-UID process can still read the fixture
files and connect to a same-UID socket through the host path. This fails the
CISO's two-way isolation requirement. Production integration needs a per-run
host UID or an equivalent protected private mount/channel before any agent launch.
The fixture does not prove revocation of a real GitHub token after run end or safe host-side Git
operations on an agent-writable checkout. The App gate must remain closed.

No deploy, App activation, installation, cron or workflow change occurred.
