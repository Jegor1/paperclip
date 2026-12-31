import { beforeEach, describe, expect, it, vi } from "vitest";

const reconcilePolicyHolds = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/agent-lifecycle.js", () => ({
  createAgentLifecycle: () => ({ reconcilePolicyHolds }),
}));

import { deliverBudgetEnforcement } from "../services/budgets.ts";
import { reconcileRunCosts } from "../services/run-cost-accounting.ts";

describe("cost settlement does no per-agent lifecycle work", () => {
  beforeEach(() => reconcilePolicyHolds.mockClear());

  it("deliverBudgetEnforcement with policy enforcement off never scans, cancels or reconciles agents", async () => {
    const db = { select: vi.fn(() => { throw new Error("no db access expected"); }) };
    const cancelWorkForScope = vi.fn(async () => undefined);
    await deliverBudgetEnforcement(db as never, { cancelWorkForScope }, "company-1", undefined);
    await deliverBudgetEnforcement(db as never, { cancelWorkForScope }, "company-1", "agent-1");
    await deliverBudgetEnforcement(db as never, { cancelWorkForScope });
    expect(reconcilePolicyHolds).not.toHaveBeenCalled();
    expect(cancelWorkForScope).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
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
