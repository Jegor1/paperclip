import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import {
  isRunScopeRequested,
  listRunScopeRecords,
  probeRunScopeCapability,
  readRunScopeRecord,
  removeRunScopeRecord,
  resolveRunScopeContext,
  runScopeUnitName,
  stopRunScope,
  sweepRunScopes,
  type RunScopeContext,
  type RunScopeSweepEntry,
} from "@paperclipai/adapter-utils/run-scope";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { logger as defaultLogger } from "../middleware/logger.js";

type Log = Pick<typeof defaultLogger, "info" | "warn" | "error">;

export function getServerRunScopeContext(env: NodeJS.ProcessEnv = process.env): RunScopeContext {
  return resolveRunScopeContext(env, resolvePaperclipInstanceRoot());
}

async function scopesUsable(env: NodeJS.ProcessEnv) {
  return isRunScopeRequested(env) && (await probeRunScopeCapability(env));
}

/**
 * Adoption failed (or the run was classified lost): the scope and everything still in it must
 * not keep running unattended. Returns what was done so the caller can log a classification.
 */
export async function terminateRunScopeForRun(
  runId: string,
  reason: string,
  options: { log?: Log; env?: NodeJS.ProcessEnv; ctx?: RunScopeContext } = {},
) {
  const log = options.log ?? defaultLogger;
  const env = options.env ?? process.env;
  if (!options.ctx && !(await scopesUsable(env))) return { handled: false as const };
  const ctx = options.ctx ?? getServerRunScopeContext(env);
  const record = await readRunScopeRecord(ctx, runId);
  const unit = runScopeUnitName(ctx.instanceId, runId);
  const result = await stopRunScope(ctx, unit);
  if (result.stopped) await removeRunScopeRecord(ctx, runId);
  log[result.stopped ? "warn" : "error"](
    { runId, taskId: record?.taskId ?? null, unit, reason, forceKilled: result.forceKilled, stopped: result.stopped },
    result.stopped
      ? "run scope terminated after failed adoption (classified orphan)"
      : "run scope could not be terminated after failed adoption",
  );
  return { handled: true as const, ...result, unit };
}

/** Reaps own run scopes/records that no running heartbeat run owns. */
export async function sweepOrphanRunScopes(
  db: Db,
  options: { keepRunIds?: ReadonlySet<string>; log?: Log; env?: NodeJS.ProcessEnv; ctx?: RunScopeContext } = {},
): Promise<RunScopeSweepEntry[]> {
  const log = options.log ?? defaultLogger;
  const env = options.env ?? process.env;
  if (!options.ctx && !(await scopesUsable(env))) return [];
  const ctx = options.ctx ?? getServerRunScopeContext(env);
  const entries = await sweepRunScopes({
    ctx,
    keepRunIds: options.keepRunIds,
    isRunActive: async (runId) => {
      // Non-UUID scopes (e.g. model probes) are not heartbeat runs: leave them to their caller.
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) return true;
      const row = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      return row?.status === "running";
    },
  });
  const acted = entries.filter((e) => e.classification !== "kept_active_run");
  if (acted.length > 0) log.warn({ entries: acted }, "run scope sweep reaped orphan resources");
  else if (entries.length > 0) log.info({ kept: entries.length }, "run scope sweep: all scopes belong to running runs");
  return entries;
}

export async function listOwnRunScopeRecordsForReport(ctx = getServerRunScopeContext()) {
  return listRunScopeRecords(ctx);
}
