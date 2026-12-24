// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderQuotaResult, QuotaHistory, SubscriptionUsageTrend } from "@paperclipai/shared";
import { PlanQuotaDashboard, type PlanQuotaDashboardProps } from "./PlanQuotaDashboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const win = (label: string, usedPercent: number | null, resetsAt: string | null = null) =>
  ({ label, usedPercent, resetsAt, valueLabel: null });

const quotas: ProviderQuotaResult[] = [
  { provider: "anthropic", accountKey: "a1", accountLabel: "Claude Max", source: "managed-connection", ok: true,
    capturedAt: "2026-12-23T10:00:00.000Z", windows: [win("Current session", 79.9, "2026-12-23T15:00:00.000Z"), win("Current week (all models)", null)] },
  { provider: "openai", accountKey: "o1", accountLabel: "Codex Pro", source: "managed-connection", ok: true,
    capturedAt: "2026-12-23T10:00:00.000Z", windows: [win("5h limit", 80), win("Weekly limit", 34)] },
];

const trend: SubscriptionUsageTrend = {
  from: "2026-12-17T00:00:00.000Z", to: "2026-12-23T12:00:00.000Z",
  days: ["17", "18", "19", "20", "21", "22", "23"].map((d, index) => ({ date: `2026-12-${d}`, providers: [
    { provider: "anthropic" as const, inputTokens: index * 100, cachedInputTokens: 0, outputTokens: 0, runCount: index },
    { provider: "openai" as const, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0 },
  ] })),
};

const history: QuotaHistory = {
  from: "2026-12-17T00:00:00.000Z", to: "2026-12-23T12:00:00.000Z",
  coverage: { firstObservedAt: "2026-12-21T08:00:00.000Z", lastObservedAt: "2026-12-23T10:00:00.000Z" },
  series: [{ provider: "anthropic", accountKey: "a1", accountLabel: "Claude Max", windowLabel: "Current session", source: "managed-connection",
    points: [{ observedAt: "2026-12-21T08:00:00.000Z", usedPercent: 40, resetsAt: null }, { observedAt: "2026-12-23T10:00:00.000Z", usedPercent: 85, resetsAt: null }] }],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

function render(props: Partial<PlanQuotaDashboardProps> = {}) {
  act(() => root.render(<PlanQuotaDashboard quotas={quotas} quotaLoading={false} quotaFailed={false}
    history={history} historyFailed={false} trend={trend} trendFailed={false} {...props} />));
}
const card = (name: string) => container.querySelector(`[aria-label="${name} plan quota"]`) as HTMLElement;
const windowEl = (cardEl: HTMLElement, label: string) => cardEl.querySelector(`[data-quota-window="${label}"]`) as HTMLElement;

describe("PlanQuotaDashboard", () => {
  it("shows the 80% warning only from 80% and keeps 79.9% unrounded", () => {
    render();
    const claude = card("Claude");
    const codex = card("Codex");
    expect(windowEl(claude, "five_hour").textContent).toContain("79.9% used");
    expect(windowEl(claude, "five_hour").textContent).not.toContain("80% or more");
    expect(windowEl(codex, "five_hour").textContent).toContain("80% used");
    expect(windowEl(codex, "five_hour").textContent).toContain("Quota at 80% or more.");
    expect(windowEl(codex, "week").textContent).not.toContain("80% or more");
    expect(codex.querySelectorAll("[role=progressbar]")[0].getAttribute("aria-label"))
      .toBe("Codex, 5 hours quota, 80% used; warning threshold 80%");
  });

  it("shows a missing percentage as unavailable, with no bar and no 0%", () => {
    render();
    const week = windowEl(card("Claude"), "week");
    expect(week.textContent).toContain("Week: quota not available");
    expect(week.textContent).toContain("The provider did not report a percentage for this window.");
    expect(week.querySelector("[role=progressbar]")).toBeNull();
    expect(week.textContent).not.toMatch(/\b0%/);
    expect(week.textContent).not.toContain("80% or more");
  });

  it("shows reset, source and update time, or says they are not available", () => {
    render();
    const claude = card("Claude");
    expect(windowEl(claude, "five_hour").textContent).toContain("Resets");
    expect(windowEl(claude, "week").textContent).toContain("Reset time not available");
    expect(claude.textContent).toContain("Source: Anthropic");
    expect(claude.textContent).toContain("Updated");
  });

  it("shows not connected and permission denied states without percentages", () => {
    render({ quotas: [
      { provider: "anthropic", accountKey: "unconnected:c:anthropic", ok: false, errorFamily: "credentials_unavailable", windows: [] },
      { provider: "openai", accountKey: "o1", ok: false, errorFamily: "permission_denied", windows: [] },
    ] });
    expect(card("Claude").textContent).toContain("Claude account not connected. Connect the account to see the plan quota.");
    expect(card("Claude").querySelector("[role=progressbar]")).toBeNull();
    expect(card("Codex").textContent).toContain("You do not have access to the plan quota for this account.");
    expect(card("Codex").textContent).not.toContain("Connect");
  });

  it("labels provider quota and agent tokens as different things and renders the 7 day table", () => {
    render();
    expect(container.textContent).toContain("Plan quotas · provider data");
    const tokens = container.querySelector('[aria-label="Agent usage via subscription"]') as HTMLElement;
    expect(tokens.textContent).toContain("Agent usage via subscription · last 7 days");
    expect(tokens.textContent).toContain("This is not the remaining plan quota.");
    const rows = tokens.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(7);
    expect(rows[0].textContent).toContain("0");
    expect(rows[6].textContent).toContain("600");
    expect(tokens.querySelector("[role=progressbar]")).toBeNull();
  });

  it("shows the observed period of the plan quota history and an empty state without zeros", () => {
    render();
    const panel = container.querySelector('[aria-label="Plan quota history"]') as HTMLElement;
    expect(panel.textContent).toContain("Observed period");
    expect(panel.textContent).toContain("No readings");
    expect(panel.querySelectorAll("tbody tr")).toHaveLength(2);
    render({ history: { ...history, coverage: null, series: [] } });
    const empty = container.querySelector('[aria-label="Plan quota history"]') as HTMLElement;
    expect(empty.textContent).toContain("Quota history not available yet.");
    expect(empty.textContent).not.toMatch(/\b0%/);
  });

  it("says the trend is unavailable instead of drawing zeros when it fails", () => {
    render({ trend: undefined, trendFailed: true });
    const tokens = container.querySelector('[aria-label="Agent usage via subscription"]') as HTMLElement;
    expect(tokens.textContent).toContain("Agent usage via subscription is not available.");
    expect(tokens.querySelector("table")).toBeNull();
  });
});
