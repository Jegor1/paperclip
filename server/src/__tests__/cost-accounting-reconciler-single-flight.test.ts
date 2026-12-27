import { describe, expect, it, vi } from "vitest";

const reconcileRunsGate = vi.hoisted(() => ({ calls: 0, release: undefined as undefined | (() => void) }));
vi.mock("../services/budgets.ts", async (orig) => {
  const actual = await orig<typeof import("../services/budgets.ts")>();
  return {
    ...actual,
    budgetService: () => ({
      reconcilePolicies: () => { reconcileRunsGate.calls++; return new Promise<void>((r) => { reconcileRunsGate.release = r; }); },
    }),
  };
});

import { createCostAccountingReconciler } from "../services/run-cost-accounting.ts";

const emptyDb = () => ({
  select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }),
  execute: async () => ({ rows: [] }),
});

describe("cost accounting reconciler single flight", () => {
  it("a second concurrent call shares the first sweep", async () => {
    const reconcile = createCostAccountingReconciler(emptyDb() as never, {});
    const a = reconcile();
    const b = reconcile();
    await vi.waitFor(() => expect(reconcileRunsGate.calls).toBe(1));
    reconcileRunsGate.release?.();
    await Promise.all([a, b]);
    expect(reconcileRunsGate.calls).toBe(1);
  });
});
