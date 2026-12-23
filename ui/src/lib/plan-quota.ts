import type { ProviderQuotaResult, QuotaHistory, SubscriptionUsageTrend } from "@paperclipai/shared";

/** AGE-7561: plan-quota dashboard helpers. Percentages come only from managed AI connections. */
export const QUOTA_WARNING_PERCENT = 80;

export type PlanProvider = "anthropic" | "openai";
export type QuotaWindowKind = "five_hour" | "week";
export type PlanAccountState = "ok" | "not_connected" | "permission_denied" | "unavailable";

export const PLAN_PROVIDERS: PlanProvider[] = ["anthropic", "openai"];
export const PROVIDER_NAME: Record<PlanProvider, string> = { anthropic: "Claude", openai: "Codex" };
export const PROVIDER_VENDOR: Record<PlanProvider, string> = { anthropic: "Anthropic", openai: "OpenAI" };
export const WINDOW_KINDS: QuotaWindowKind[] = ["five_hour", "week"];
export const WINDOW_NAME: Record<QuotaWindowKind, string> = { five_hour: "5 hours", week: "Week" };

const WINDOW_LABELS: Record<QuotaWindowKind, string[]> = {
  five_hour: ["current session", "5h limit", "5h"],
  week: ["current week (all models)", "weekly limit", "7d"],
};

export function windowKind(label: string): QuotaWindowKind | null {
  const normalized = label.trim().toLowerCase();
  for (const kind of WINDOW_KINDS) if (WINDOW_LABELS[kind].includes(normalized)) return kind;
  return null;
}

export function isQuotaWarning(usedPercent: number | null): boolean {
  return usedPercent !== null && Number.isFinite(usedPercent) && usedPercent >= QUOTA_WARNING_PERCENT;
}

/** Up to one decimal, never rounded up to the threshold (79.9 stays 79.9). */
export function formatQuotaPercent(value: number): string {
  const truncated = Math.floor(value * 10 + 1e-9) / 10;
  return `${Number.isInteger(truncated) ? truncated.toFixed(0) : truncated.toFixed(1)}%`;
}

export interface PlanQuotaWindowView {
  kind: QuotaWindowKind;
  usedPercent: number | null;
  resetsAt: string | null;
  warning: boolean;
}

export interface PlanQuotaAccountView {
  key: string;
  label: string | null;
  state: PlanAccountState;
  capturedAt: string | null;
  source: string | null;
  windows: PlanQuotaWindowView[];
}

export interface PlanQuotaCardView {
  provider: PlanProvider;
  accounts: PlanQuotaAccountView[];
}

function accountState(result: ProviderQuotaResult): PlanAccountState {
  if (result.ok) return "ok";
  if (result.errorFamily === "credentials_unavailable") return "not_connected";
  if (result.errorFamily === "permission_denied") return "permission_denied";
  // Kept windows (last successful reading through a transient failure) are still shown.
  return result.windows.length > 0 ? "ok" : "unavailable";
}

function accountView(result: ProviderQuotaResult): PlanQuotaAccountView {
  const state = accountState(result);
  const windows = WINDOW_KINDS.map((kind): PlanQuotaWindowView => {
    const match = state === "ok" ? result.windows.find(window => windowKind(window.label) === kind) : undefined;
    const usedPercent = match && typeof match.usedPercent === "number" && Number.isFinite(match.usedPercent) ? match.usedPercent : null;
    return { kind, usedPercent, resetsAt: match?.resetsAt ?? null, warning: isQuotaWarning(usedPercent) };
  });
  return { key: result.accountKey ?? result.provider, label: result.accountLabel ?? null, state,
    capturedAt: result.capturedAt ?? null, source: result.source ?? null, windows };
}

const emptyAccount = (provider: PlanProvider, state: PlanAccountState): PlanQuotaAccountView => ({
  key: `${state}:${provider}`, label: null, state, capturedAt: null, source: null,
  windows: WINDOW_KINDS.map(kind => ({ kind, usedPercent: null, resetsAt: null, warning: false })),
});

/** One card per provider (Claude first), one block per connected account. */
export function planQuotaCards(results: ProviderQuotaResult[] | undefined, requestFailed = false): PlanQuotaCardView[] {
  return PLAN_PROVIDERS.map(provider => {
    const own = (results ?? []).filter(result => result.provider === provider);
    if (own.length === 0) return { provider, accounts: [emptyAccount(provider, results === undefined && requestFailed ? "unavailable" : "not_connected")] };
    return { provider, accounts: own.map(accountView) };
  });
}

export interface HistorySeriesView {
  key: string;
  kind: QuotaWindowKind;
  accountLabel: string | null;
  firstObservedAt: string;
  lastObservedAt: string;
  points: { observedAt: string; usedPercent: number }[];
}

export interface HistoryPanelView {
  provider: PlanProvider;
  series: HistorySeriesView[];
}

export function historyPanels(history: QuotaHistory | undefined): HistoryPanelView[] {
  return PLAN_PROVIDERS.map(provider => ({
    provider,
    series: (history?.series ?? []).flatMap((series): HistorySeriesView[] => {
      const kind = windowKind(series.windowLabel);
      const points = series.points
        .filter(point => Number.isFinite(point.usedPercent))
        .map(point => ({ observedAt: point.observedAt, usedPercent: point.usedPercent }))
        .sort((a, b) => a.observedAt.localeCompare(b.observedAt));
      if (series.provider !== provider || !kind || points.length === 0) return [];
      return [{ key: `${series.accountKey}:${kind}`, kind, accountLabel: series.accountLabel, points,
        firstObservedAt: points[0].observedAt, lastObservedAt: points[points.length - 1].observedAt }];
    }).sort((a, b) => WINDOW_KINDS.indexOf(a.kind) - WINDOW_KINDS.indexOf(b.kind)),
  }));
}

export interface TrendRow {
  date: string;
  claude: { tokens: number; runs: number };
  codex: { tokens: number; runs: number };
}

export function trendRows(trend: SubscriptionUsageTrend): TrendRow[] {
  return trend.days.map(day => {
    const usage = (provider: PlanProvider) => {
      const row = day.providers.find(entry => entry.provider === provider);
      return row
        ? { tokens: row.inputTokens + row.cachedInputTokens + row.outputTokens, runs: row.runCount }
        : { tokens: 0, runs: 0 };
    };
    return { date: day.date, claude: usage("anthropic"), codex: usage("openai") };
  });
}
