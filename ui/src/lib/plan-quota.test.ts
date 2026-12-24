import { describe, expect, it } from "vitest";
import type { ProviderQuotaResult, QuotaHistory, SubscriptionUsageTrend } from "@paperclipai/shared";
import {
  formatQuotaPercent,
  historyPanels,
  isQuotaWarning,
  planQuotaCards,
  trendRows,
} from "./plan-quota";

const claude = (windows: ProviderQuotaResult["windows"], extra: Partial<ProviderQuotaResult> = {}): ProviderQuotaResult => ({
  provider: "anthropic", accountKey: "a1", accountLabel: "Claude Max", source: "managed-connection",
  capturedAt: "2026-12-23T10:00:00.000Z", ok: true, windows, ...extra,
});
const win = (label: string, usedPercent: number | null, resetsAt: string | null = null) =>
  ({ label, usedPercent, resetsAt, valueLabel: null });

describe("isQuotaWarning", () => {
  it("warns from 80% inclusive and never for missing values", () => {
    expect(isQuotaWarning(79.9)).toBe(false);
    expect(isQuotaWarning(80)).toBe(true);
    expect(isQuotaWarning(100)).toBe(true);
    expect(isQuotaWarning(null)).toBe(false);
  });
});

describe("formatQuotaPercent", () => {
  it("keeps 79.9 instead of rounding it to 80", () => {
    expect(formatQuotaPercent(79.9)).toBe("79.9%");
    expect(formatQuotaPercent(80)).toBe("80%");
  });
});

describe("planQuotaCards", () => {
  it("maps the 5 hour and week windows of both providers in order", () => {
    const cards = planQuotaCards([
      claude([win("Current week (all models)", 82), win("Current session", 79.9, "2026-12-23T15:00:00.000Z"), win("Current week (Sonnet only)", 10)]),
      { provider: "openai", accountKey: "o1", accountLabel: "Codex Pro", ok: true, capturedAt: "2026-12-23T10:00:00.000Z",
        source: "managed-connection", windows: [win("5h limit", 80), win("Weekly limit", 34)] },
    ]);
    expect(cards.map(card => card.provider)).toEqual(["anthropic", "openai"]);
    const [c, o] = cards;
    expect(c.accounts[0].state).toBe("ok");
    expect(c.accounts[0].windows.map(w => [w.kind, w.usedPercent, w.warning])).toEqual([["five_hour", 79.9, false], ["week", 82, true]]);
    expect(c.accounts[0].windows[0].resetsAt).toBe("2026-12-23T15:00:00.000Z");
    expect(o.accounts[0].windows.map(w => [w.kind, w.usedPercent, w.warning])).toEqual([["five_hour", 80, true], ["week", 34, false]]);
  });

  it("marks a missing percentage as unavailable, without a zero and without a warning", () => {
    const [c] = planQuotaCards([claude([win("Current session", null)])]);
    const [fiveHour, week] = c.accounts[0].windows;
    expect(fiveHour).toMatchObject({ kind: "five_hour", usedPercent: null, warning: false });
    expect(week).toMatchObject({ kind: "week", usedPercent: null, warning: false });
  });

  it("distinguishes not connected, permission denied and unavailable accounts", () => {
    const cards = planQuotaCards([
      claude([], { ok: false, errorFamily: "credentials_unavailable", accountKey: "unconnected:c:anthropic" }),
      { provider: "openai", accountKey: "o1", ok: false, errorFamily: "permission_denied", windows: [] },
    ]);
    expect(cards[0].accounts[0].state).toBe("not_connected");
    expect(cards[1].accounts[0].state).toBe("permission_denied");
    expect(planQuotaCards([claude([], { ok: false, errorFamily: "provider_unavailable" })])[0].accounts[0].state).toBe("unavailable");
  });

  it("shows a provider with no result as not connected", () => {
    const cards = planQuotaCards([claude([win("Current session", 10)])]);
    expect(cards[1].provider).toBe("openai");
    expect(cards[1].accounts[0].state).toBe("not_connected");
  });

  it("treats a failed request with no data as unavailable, not as zero", () => {
    const cards = planQuotaCards(undefined, true);
    expect(cards.every(card => card.accounts[0].state === "unavailable")).toBe(true);
  });
});

describe("historyPanels", () => {
  const history: QuotaHistory = {
    from: "2026-12-17T00:00:00.000Z", to: "2026-12-23T12:00:00.000Z",
    coverage: { firstObservedAt: "2026-12-21T08:00:00.000Z", lastObservedAt: "2026-12-23T10:00:00.000Z" },
    series: [
      { provider: "anthropic", accountKey: "a1", accountLabel: "Claude Max", windowLabel: "Current session", source: "managed-connection",
        points: [{ observedAt: "2026-12-21T08:00:00.000Z", usedPercent: 40, resetsAt: null }, { observedAt: "2026-12-23T10:00:00.000Z", usedPercent: 85, resetsAt: null }] },
      { provider: "anthropic", accountKey: "a1", accountLabel: "Claude Max", windowLabel: "Current week (Sonnet only)", source: "managed-connection",
        points: [{ observedAt: "2026-12-22T08:00:00.000Z", usedPercent: 5, resetsAt: null }] },
    ],
  };

  it("keeps only 5 hour and week series and reports the observed period per series", () => {
    const panels = historyPanels(history);
    expect(panels.map(panel => panel.provider)).toEqual(["anthropic", "openai"]);
    expect(panels[0].series).toHaveLength(1);
    expect(panels[0].series[0]).toMatchObject({ kind: "five_hour", firstObservedAt: "2026-12-21T08:00:00.000Z", lastObservedAt: "2026-12-23T10:00:00.000Z" });
    expect(panels[1].series).toEqual([]);
  });
});

describe("trendRows", () => {
  it("adds input, cached and output tokens per provider and keeps real zeros", () => {
    const trend: SubscriptionUsageTrend = { from: "2026-12-17T00:00:00.000Z", to: "2026-12-23T12:00:00.000Z", days: [
      { date: "2026-12-22", providers: [
        { provider: "anthropic", inputTokens: 10, cachedInputTokens: 5, outputTokens: 2, runCount: 3 },
        { provider: "openai", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0 },
      ] },
    ] };
    expect(trendRows(trend)).toEqual([{ date: "2026-12-22", claude: { tokens: 17, runs: 3 }, codex: { tokens: 0, runs: 0 } }]);
  });
});
