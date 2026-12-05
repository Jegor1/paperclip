import { heartbeatRuns, instanceSettings, type Db } from "@paperclipai/db";
import {
  DEFAULT_GLOBAL_RUNNING_RUNS,
  MAX_GLOBAL_RUNNING_RUNS,
  MIN_GLOBAL_RUNNING_RUNS,
} from "@paperclipai/shared";
import { eq, sql } from "drizzle-orm";

/**
 * Instance-wide admission for queued -> running (AGE-6398).
 *
 * Every claim transaction takes the same transaction-scoped advisory lock,
 * counts running runs and admits only below the configured cap, then flips the
 * run in the same transaction. Server processes sharing the database serialize
 * on the lock, so the cap holds across processes and restarts. The lock is
 * released at commit: it is never held while a run executes.
 */
export const GLOBAL_RUN_ADMISSION_LOCK_KEY = "paperclip:heartbeat:global-run-admission";

export type GlobalRunAdmission = {
  admitted: boolean;
  limit: number;
  running: number;
};

export function normalizeGlobalRunLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return DEFAULT_GLOBAL_RUNNING_RUNS;
  if (value < MIN_GLOBAL_RUNNING_RUNS || value > MAX_GLOBAL_RUNNING_RUNS) return DEFAULT_GLOBAL_RUNNING_RUNS;
  return value;
}

export async function readGlobalRunLimit(db: Db): Promise<number> {
  const [row] = await db
    .select({ general: instanceSettings.general })
    .from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, "default"))
    .limit(1);
  return normalizeGlobalRunLimit(row?.general?.maxGlobalRunningRuns);
}

export async function countGlobalRunningRuns(db: Db): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.status, "running"));
  return Number(row?.count ?? 0);
}

/**
 * Call inside the claim transaction, after the run's own row locks and right
 * before the conditional update to "running". Lowering the cap never touches
 * runs already running: it only refuses new admissions until enough finish.
 */
export async function acquireGlobalRunAdmission(tx: Db): Promise<GlobalRunAdmission> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${GLOBAL_RUN_ADMISSION_LOCK_KEY}, 0))`);
  const limit = await readGlobalRunLimit(tx);
  const running = await countGlobalRunningRuns(tx);
  return { admitted: running < limit, limit, running };
}
