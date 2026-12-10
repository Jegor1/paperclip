import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { quotaWindowObservations, type Db } from "@paperclipai/db";
import type { QuotaHistory, QuotaHistorySeries, QuotaWindow } from "@paperclipai/shared";

/** AGE-7565: append-only history of plan-quota percentages from managed AI connections. */

const HISTORY_DAYS = 7;
const RECORDED_PROVIDERS = new Set(["anthropic", "openai"]);

export interface QuotaAccountRef {
  connectionId: string;
  grantId: string;
}

export interface QuotaObservationInput extends QuotaAccountRef {
  companyId: string;
  provider: string;
  accountLabel?: string | null;
  source: string;
  observedAt: string | Date;
  windows: QuotaWindow[];
}

/** Stable across credential rotation, unlike the cache key in quota-windows; never derived from secrets. */
export function quotaHistoryAccountKey(companyId: string, account: QuotaAccountRef): string {
  return createHash("sha256").update(JSON.stringify(["quota-history", companyId, account.connectionId, account.grantId])).digest("hex");
}

/** Records one successful reading. Windows without a numeric percentage are skipped, never stored as zero. */
export async function recordQuotaObservations(db: Db, input: QuotaObservationInput): Promise<number> {
  if (!RECORDED_PROVIDERS.has(input.provider)) return 0;
  const observedAt = new Date(input.observedAt);
  if (Number.isNaN(observedAt.getTime())) return 0;
  const accountKey = quotaHistoryAccountKey(input.companyId, input);
  const rows = input.windows.flatMap(window => {
    const percent = window.usedPercent;
    if (typeof percent !== "number" || !Number.isFinite(percent) || !window.label) return [];
    const resetsAt = window.resetsAt ? new Date(window.resetsAt) : null;
    return [{
      companyId: input.companyId,
      provider: input.provider,
      connectionId: input.connectionId,
      grantId: input.grantId,
      accountKey,
      accountLabel: input.accountLabel ?? null,
      windowLabel: window.label,
      usedPercent: percent,
      resetsAt: resetsAt && !Number.isNaN(resetsAt.getTime()) ? resetsAt : null,
      source: input.source,
      observedAt,
    }];
  });
  if (!rows.length) return 0;
  const inserted = await db.insert(quotaWindowObservations).values(rows).onConflictDoNothing()
    .returning({ id: quotaWindowObservations.id });
  return inserted.length;
}

/** Last seven days of readings, limited to the accounts the caller can see. */
export async function quotaHistory(db: Db, companyId: string, accounts: QuotaAccountRef[], now = new Date()): Promise<QuotaHistory> {
  const from = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000);
  const empty: QuotaHistory = { from: from.toISOString(), to: now.toISOString(), coverage: null, series: [] };
  const allowed = [...new Set(accounts.map(account => quotaHistoryAccountKey(companyId, account)))];
  if (!allowed.length) return empty;
  // Visibility filter runs in SQL (index company_id, account_key, observed_at): never load other accounts' rows.
  const t = quotaWindowObservations;
  const rows = await db.select({
    provider: t.provider, accountKey: t.accountKey, accountLabel: t.accountLabel, windowLabel: t.windowLabel,
    usedPercent: t.usedPercent, resetsAt: t.resetsAt, source: t.source, observedAt: t.observedAt,
  }).from(t)
    .where(and(eq(t.companyId, companyId), inArray(t.accountKey, allowed), gte(t.observedAt, from), lte(t.observedAt, now)))
    .orderBy(asc(t.observedAt), asc(t.windowLabel));
  const series = new Map<string, QuotaHistorySeries>();
  let first: Date | null = null;
  let last: Date | null = null;
  for (const row of rows) {
    if (row.usedPercent == null) continue;
    const key = JSON.stringify([row.provider, row.accountKey, row.windowLabel]);
    let entry = series.get(key);
    if (!entry) {
      entry = { provider: row.provider, accountKey: row.accountKey, accountLabel: row.accountLabel, windowLabel: row.windowLabel, source: row.source, points: [] };
      series.set(key, entry);
    }
    entry.accountLabel = row.accountLabel ?? entry.accountLabel;
    entry.points.push({ observedAt: row.observedAt.toISOString(), usedPercent: row.usedPercent, resetsAt: row.resetsAt?.toISOString() ?? null });
    if (!first || row.observedAt < first) first = row.observedAt;
    if (!last || row.observedAt > last) last = row.observedAt;
  }
  return {
    ...empty,
    coverage: first && last ? { firstObservedAt: first.toISOString(), lastObservedAt: last.toISOString() } : null,
    series: [...series.values()].sort((a, b) => a.provider.localeCompare(b.provider)
      || (a.accountLabel ?? "").localeCompare(b.accountLabel ?? "") || a.accountKey.localeCompare(b.accountKey)
      || a.windowLabel.localeCompare(b.windowLabel)),
  };
}
