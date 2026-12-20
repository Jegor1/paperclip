/**
 * Adoptable runs: isolate local child processes from the server cgroup (AGE-7480).
 *
 * `paperclipai.service` runs with the systemd default `KillMode=control-group`, so a
 * `systemctl --user restart` terminates every process in the service cgroup, including the
 * agent children that hot-restart adoption wants to keep alive. When the server is managed by
 * systemd, each local child is therefore started inside its own transient *user scope*
 * (`systemd-run --user --scope`), which lives under `user@<uid>.service`, not under the server
 * unit. The scope name is deterministic (`paperclip-<instance>-run-<runId>.scope`) and a small
 * registry record (run, task, unit, state) is written BEFORE the child is spawned, so a new
 * controller can always find, adopt, or reap the unit, even after a crash between spawn and the
 * persistence of the process handle.
 *
 * The sweep only ever touches units whose name matches this instance's own prefix AND for which
 * a registry record exists; foreign units and processes are never signalled.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export type RunScopeState = "starting" | "running" | "finished";

export type RunScopeRecord = {
  version: 1;
  runId: string;
  taskId: string | null;
  companyId: string | null;
  agentId: string | null;
  instanceId: string;
  unit: string;
  state: RunScopeState;
  createdAt: string;
  updatedAt: string;
  serverPid: number;
  pid: number | null;
  processGroupId: number | null;
};

export type SystemctlRunner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ stdout: string; stderr: string; code: number }>;

const RUN_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const INSTANCE_RE = /^[a-zA-Z0-9_-]+$/;
export const RUN_SCOPE_DIRNAME = "run-scopes";

export function defaultSystemctlRunner(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout: 15_000, env, windowsHide: true },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? ((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0;
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code });
      },
    );
  });
}

export function runScopeUnitName(instanceId: string, runId: string): string {
  if (!INSTANCE_RE.test(instanceId)) throw new Error(`Invalid instance id '${instanceId}'`);
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id '${runId}'`);
  return `paperclip-${instanceId}-run-${runId}.scope`;
}

export function runScopeUnitPrefix(instanceId: string) {
  return `paperclip-${instanceId}-run-`;
}

/** Returns the runId encoded in an own-instance unit name, or null for any foreign unit. */
export function parseOwnRunScopeUnit(unit: string, instanceId: string): string | null {
  const prefix = runScopeUnitPrefix(instanceId);
  if (!unit.startsWith(prefix) || !unit.endsWith(".scope")) return null;
  const runId = unit.slice(prefix.length, -".scope".length);
  return RUN_ID_RE.test(runId) ? runId : null;
}

export type RunScopeContext = {
  instanceId: string;
  registryDir: string;
  env: NodeJS.ProcessEnv;
};

export function resolveRunScopeContext(
  env: NodeJS.ProcessEnv,
  instanceRoot: string,
): RunScopeContext {
  const instanceId = env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
  return { instanceId, registryDir: path.join(instanceRoot, RUN_SCOPE_DIRNAME), env };
}

/**
 * Scopes are used only for a systemd-managed server (or when forced with
 * PAPERCLIP_RUN_SCOPE=1). PAPERCLIP_RUN_SCOPE=0 is the rollback switch.
 */
export function isRunScopeRequested(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "linux") return false;
  const flag = env.PAPERCLIP_RUN_SCOPE?.trim();
  if (flag === "0" || flag === "false") return false;
  if (flag === "1" || flag === "true") return true;
  return env.PAPERCLIP_SERVICE_MANAGED === "1";
}

let scopeCapabilityCache: Promise<boolean> | null = null;

/** Probes once whether `systemd-run --user` can reach the user manager. */
export function probeRunScopeCapability(
  env: NodeJS.ProcessEnv,
  runner: SystemctlRunner = defaultSystemctlRunner,
): Promise<boolean> {
  if (!scopeCapabilityCache) {
    scopeCapabilityCache = runner("systemctl", ["--user", "show", "--property=Version", "--value"], env)
      .then((r) => r.code === 0 && r.stdout.trim().length > 0)
      .catch(() => false);
  }
  return scopeCapabilityCache;
}

export function resetRunScopeCapabilityCacheForTests() {
  scopeCapabilityCache = null;
}

function recordPath(ctx: RunScopeContext, runId: string) {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id '${runId}'`);
  return path.join(ctx.registryDir, `${runId}.json`);
}

async function writeRecordAtomic(file: string, record: RunScopeRecord) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

export async function readRunScopeRecord(
  ctx: RunScopeContext,
  runId: string,
): Promise<RunScopeRecord | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(recordPath(ctx, runId), "utf8")) as RunScopeRecord;
    if (parsed?.version !== 1 || parsed.runId !== runId || parsed.instanceId !== ctx.instanceId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function listRunScopeRecords(ctx: RunScopeContext): Promise<RunScopeRecord[]> {
  let names: string[] = [];
  try {
    names = await fs.readdir(ctx.registryDir);
  } catch {
    return [];
  }
  const records: RunScopeRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const record = await readRunScopeRecord(ctx, name.slice(0, -".json".length));
    if (record) records.push(record);
  }
  return records;
}

export async function removeRunScopeRecord(ctx: RunScopeContext, runId: string) {
  await fs.unlink(recordPath(ctx, runId)).catch(() => undefined);
}

/**
 * Registers the run-task-unit relation (state "starting") and returns the wrapped command.
 * Must complete before the child is spawned.
 */
export async function registerRunScope(input: {
  ctx: RunScopeContext;
  runId: string;
  taskId?: string | null;
  companyId?: string | null;
  agentId?: string | null;
  command: string;
  args: string[];
  now?: Date;
}): Promise<{ unit: string; command: string; args: string[] }> {
  const unit = runScopeUnitName(input.ctx.instanceId, input.runId);
  const now = (input.now ?? new Date()).toISOString();
  await writeRecordAtomic(recordPath(input.ctx, input.runId), {
    version: 1,
    runId: input.runId,
    taskId: input.taskId ?? null,
    companyId: input.companyId ?? null,
    agentId: input.agentId ?? null,
    instanceId: input.ctx.instanceId,
    unit,
    state: "starting",
    createdAt: now,
    updatedAt: now,
    serverPid: process.pid,
    pid: null,
    processGroupId: null,
  });
  const description = `Paperclip run ${input.runId} task ${input.taskId ?? "-"}`;
  return {
    unit,
    command: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unit}`,
      `--description=${description}`,
      "--",
      // Children must survive losing the server's stdio pipes after a restart.
      "sh",
      "-c",
      'trap "" PIPE; exec "$@"',
      "paperclip-run",
      input.command,
      ...input.args,
    ],
  };
}

export async function markRunScopeRunning(
  ctx: RunScopeContext,
  runId: string,
  meta: { pid: number; processGroupId: number | null },
) {
  const record = await readRunScopeRecord(ctx, runId);
  if (!record) return;
  await writeRecordAtomic(recordPath(ctx, runId), {
    ...record,
    state: "running",
    pid: meta.pid,
    processGroupId: meta.processGroupId,
    updatedAt: new Date().toISOString(),
  });
}

export async function isRunScopeUnitActive(
  ctx: RunScopeContext,
  unit: string,
  runner: SystemctlRunner = defaultSystemctlRunner,
): Promise<boolean> {
  if (parseOwnRunScopeUnit(unit, ctx.instanceId) === null) return false;
  const r = await runner("systemctl", ["--user", "is-active", unit], ctx.env);
  return r.code === 0 && /^(active|activating|deactivating)$/.test(r.stdout.trim());
}

/** Lists this instance's own run scopes known to systemd (any state). */
export async function listOwnRunScopeUnits(
  ctx: RunScopeContext,
  runner: SystemctlRunner = defaultSystemctlRunner,
): Promise<string[]> {
  const r = await runner(
    "systemctl",
    ["--user", "list-units", "--all", "--type=scope", "--plain", "--no-legend", "--no-pager", `${runScopeUnitPrefix(ctx.instanceId)}*`],
    ctx.env,
  );
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((unit) => parseOwnRunScopeUnit(unit, ctx.instanceId) !== null);
}

/** Stops an own scope: SIGTERM, then SIGKILL after the grace period. Never touches foreign units. */
export async function stopRunScope(
  ctx: RunScopeContext,
  unit: string,
  options: { graceMs?: number; runner?: SystemctlRunner; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ stopped: boolean; forceKilled: boolean }> {
  if (parseOwnRunScopeUnit(unit, ctx.instanceId) === null) return { stopped: false, forceKilled: false };
  const runner = options.runner ?? defaultSystemctlRunner;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const graceMs = options.graceMs ?? 5_000;
  if (!(await isRunScopeUnitActive(ctx, unit, runner))) return { stopped: true, forceKilled: false };
  await runner("systemctl", ["--user", "kill", "--signal=SIGTERM", unit], ctx.env);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!(await isRunScopeUnitActive(ctx, unit, runner))) return { stopped: true, forceKilled: false };
    await sleep(200);
  }
  await runner("systemctl", ["--user", "kill", "--signal=SIGKILL", unit], ctx.env);
  await runner("systemctl", ["--user", "stop", unit], ctx.env);
  return { stopped: !(await isRunScopeUnitActive(ctx, unit, runner)), forceKilled: true };
}

/** End-of-run cleanup: stop whatever is left in the unit and drop the registry record. */
export async function finalizeRunScope(
  ctx: RunScopeContext,
  runId: string,
  options: { runner?: SystemctlRunner } = {},
) {
  const unit = runScopeUnitName(ctx.instanceId, runId);
  const result = await stopRunScope(ctx, unit, { runner: options.runner, graceMs: 2_000 });
  if (result.stopped) await removeRunScopeRecord(ctx, runId);
  return result;
}

export type RunScopeSweepEntry = {
  runId: string;
  unit: string;
  classification:
    | "kept_active_run"
    | "stopped_orphan_unit"
    | "removed_stale_record"
    | "stopped_starting_crash"
    | "stop_failed";
  reason: string;
};

/**
 * Reaps own units and records that no running run owns. `isRunActive` must answer from the
 * database (status "running"). Records in state "starting" whose server is gone are the
 * crash-between-spawn-and-handle case; records without a unit are the crash-after-end case.
 */
export async function sweepRunScopes(input: {
  ctx: RunScopeContext;
  isRunActive: (runId: string) => Promise<boolean>;
  runner?: SystemctlRunner;
  /** Runs adoption wants to keep even if the DB row is momentarily not "running". */
  keepRunIds?: ReadonlySet<string>;
}): Promise<RunScopeSweepEntry[]> {
  const { ctx } = input;
  const runner = input.runner ?? defaultSystemctlRunner;
  const entries: RunScopeSweepEntry[] = [];
  const units = new Set(await listOwnRunScopeUnits(ctx, runner));
  const records = new Map((await listRunScopeRecords(ctx)).map((r) => [r.runId, r]));
  const runIds = new Set<string>(records.keys());
  for (const unit of units) {
    const id = parseOwnRunScopeUnit(unit, ctx.instanceId);
    if (id) runIds.add(id);
  }
  for (const runId of runIds) {
    const unit = runScopeUnitName(ctx.instanceId, runId);
    const record = records.get(runId) ?? null;
    const active = (await input.isRunActive(runId)) || input.keepRunIds?.has(runId) === true;
    const unitActive = await isRunScopeUnitActive(ctx, unit, runner);
    if (active && unitActive) {
      entries.push({ runId, unit, classification: "kept_active_run", reason: "run_running_and_unit_active" });
      continue;
    }
    if (unitActive) {
      const result = await stopRunScope(ctx, unit, { runner });
      if (result.stopped) {
        await removeRunScopeRecord(ctx, runId);
        entries.push({
          runId,
          unit,
          classification: record?.state === "starting" ? "stopped_starting_crash" : "stopped_orphan_unit",
          reason: record ? `record_state_${record.state}_run_not_running` : "unit_without_record_run_not_running",
        });
      } else {
        entries.push({ runId, unit, classification: "stop_failed", reason: "unit_still_active_after_kill" });
      }
      continue;
    }
    // Unit already gone: the record is stale (crash between end of run and cleanup).
    if (!active) {
      await removeRunScopeRecord(ctx, runId);
      entries.push({ runId, unit, classification: "removed_stale_record", reason: "unit_gone_run_not_running" });
    }
  }
  return entries;
}
