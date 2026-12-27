import { beforeEach, describe, expect, it, vi } from "vitest";

const reconcilePolicyHolds = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/agent-lifecycle.js", () => ({
  createAgentLifecycle: () => ({ reconcilePolicyHolds }),
}));

import { deliverBudgetEnforcement } from "../services/budgets.ts";
import { reconcileRunCosts } from "../services/run-cost-accounting.ts";

describe("cost settlement does no per-agent lifecycle work", () => {
  beforeEach(() => reconcilePolicyHolds.mockClear());

  it("deliverBudgetEnforcement never scans all agents; only an explicit agent id reconciles that one agent", async () => {
    const db = { select: vi.fn(() => { throw new Error("no db access expected"); }) };
    await deliverBudgetEnforcement(db as never, {}, "company-1", undefined);
    expect(reconcilePolicyHolds).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    await deliverBudgetEnforcement(db as never, {}, "company-1", "agent-1");
    expect(reconcilePolicyHolds).toHaveBeenCalledTimes(1);
    expect(reconcilePolicyHolds).toHaveBeenCalledWith("company-1", "agent-1");
  });

  it("the cost sweep does not reconcile budget policies or touch any agent lifecycle", async () => {
    const select = vi.fn(() => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }));
    const execute = vi.fn(async () => ({ rows: [] }));
    const db = { select, execute, selectDistinct: vi.fn(() => { throw new Error("policy scopes must not be read"); }) };
    await expect(reconcileRunCosts(db as never, {})).resolves.toEqual({ scanned: 0, accounted: 0 });
    expect(db.selectDistinct).not.toHaveBeenCalled();
    expect(reconcilePolicyHolds).not.toHaveBeenCalled();
  });
});
