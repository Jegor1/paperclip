# Adoptable runs in their own systemd scope (AGE-7480)

## Problem

`paperclipai.service` uses the systemd default `KillMode=control-group`. `systemctl --user restart`
therefore sends SIGTERM to **every** process in the service cgroup. Local agent children
(`opencode_local`, `claude_local`, ...) were spawned from the server and stayed in that cgroup, so
hot-restart adoption (`reconcileHotRestartAdoption`) found `process_not_alive` and reported them as
`lostRunIds` (incident AGE-7430). `KillMode=process` alone is not an accepted fix: it leaves
unmanaged processes behind with no owner.

## Behaviour

When the server is systemd-managed (`PAPERCLIP_SERVICE_MANAGED=1`, set by the unit) and the user
manager answers `systemctl --user show`, `runChildProcess` starts every local child as

    systemd-run --user --scope --quiet --collect --unit=paperclip-<instance>-run-<runId>.scope \
      --description="Paperclip run <runId> task <taskId>" -- sh -c 'trap "" PIPE; exec "$@"' paperclip-run <cmd> <args>

`systemd-run --scope` moves itself into a transient scope under `user@<uid>.service` and `exec`s the
command, so the PID, the process group and the stdio pipes are the ones the server already tracks.
The scope is **not** part of `paperclipai.service`, so the restart does not signal it.
`trap "" PIPE` keeps shell-based children alive when the old server's pipes close.
The server stays on `KillMode=control-group`; the unit file is not changed.

Lifecycle:

1. **Register before spawn.** `<instanceRoot>/run-scopes/<runId>.json` (runId, taskId, companyId,
   agentId, instance, unit, state `starting`) is written before the child starts. State becomes
   `running` with pid/pgid right after spawn, before the DB handle is persisted (`onSpawn`). A crash
   between spawn and persistence therefore leaves a record and a deterministic unit name.
2. **Admission closes at intent.** `getSchedulingSuppression()` returns `hot_restart_pending` as soon
   as a `hot-restart-intent.json` targeting this server PID exists, so no run can be claimed in the
   window between the intent and SIGTERM.
3. **Adoption.** Unchanged logic (PID/group alive => `adopted`), now able to succeed because the
   child is outside the server cgroup. It is idempotent: the DB update is conditional on
   `status=running` and the report is keyed to the request.
4. **Failure.** A run classified `lost` has its scope terminated (SIGTERM, grace 5 s, SIGKILL) and the
   record removed; the log line `run scope terminated after failed adoption (classified orphan)`
   carries runId, taskId, unit.
5. **Finalization.** When the child closes (or errors) the unit is stopped and the record removed. A
   crash between end of run and cleanup is repaired by the sweep.
6. **Sweep** (after adoption and at the end of every `reapOrphanedRuns`): considers only units named
   `paperclip-<this instance>-run-<uuid>.scope` and records in this instance's `run-scopes/`. A unit
   or record whose run is not `running` in the DB is stopped/removed (`stopped_orphan_unit`,
   `stopped_starting_crash`, `removed_stale_record`). Foreign units and processes are never signalled.

Remote execution (ssh) children and non-Linux hosts are untouched.

## Operations

- Inspect: `systemctl --user list-units 'paperclip-*-run-*.scope'`; `systemd-cgls -u <unit>`.
- Manual cleanup of one run: `systemctl --user stop paperclip-<instance>-run-<runId>.scope`.
- Note: a scope's children outlive `systemctl --user stop paperclipai.service`. Stopping the service
  for good (not a restart) leaves running agents alive until the next controller adopts or sweeps
  them; stop them with the command above if that is not wanted.
- After a restart the old stdout/stderr pipes are gone: an adopted run keeps working through the
  Paperclip API, but its transcript is no longer captured by the new controller.

## Rollback

- Runtime switch, no deploy: set `PAPERCLIP_RUN_SCOPE=0` in the service environment and restart; new
  children return to the server cgroup (old behaviour). Existing scopes are reaped by the sweep or
  by `systemctl --user stop 'paperclip-*-run-*.scope'`.
- Code rollback: revert the PR; leftover scopes/records are inert and can be removed with
  `systemctl --user stop` and `rm -r <instanceRoot>/run-scopes`.
- `PAPERCLIP_RUN_SCOPE=1` forces scopes outside a managed service (used by the isolated test).
