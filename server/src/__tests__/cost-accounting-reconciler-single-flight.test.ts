import { describe, expect, it, vi } from "vitest";
import { createCostAccountingReconciler } from "../services/run-cost-accounting.ts";

describe("cost accounting reconciler single flight", () => {
  it("a second concurrent call shares the first sweep", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const limit = vi.fn(async () => { await gate; return []; });
    const db = {
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) }),
      execute: async () => ({ rows: [] }),
    };
    const reconcile = createCostAccountingReconciler(db as never, {});
    const a = reconcile();
    const b = reconcile();
    await vi.waitFor(() => expect(limit).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([a, b]);
    expect(limit).toHaveBeenCalledTimes(1);
  });
});
