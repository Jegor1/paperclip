import { describe, expect, it, vi } from "vitest";
import { reconcileLostInteractionWakes, LOST_INTERACTION_WAKE_MAX_RETRIES } from "./lost-interaction-wakes.js";

type Step = unknown[];
function fakeDb(steps: Step[]) {
  const queue = [...steps];
  const chain: any = {
    from: () => chain, innerJoin: () => chain, where: () => chain, orderBy: () => chain, set: () => chain,
    limit: () => chain, offset: () => chain,
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(queue.shift() ?? []).then(res, rej),
  };
  return { select: () => chain, update: () => chain } as any;
}
const row = { id: "i1", issueId: "t1", companyId: "c", kind: "request_confirmation", addresseeAgentId: "a1", createdAt: new Date(0) };

describe("reconcileLostInteractionWakes", () => {
  it("riaccoda il wake se l'interlocutore non ha giri", async () => {
    const wake = vi.fn(async () => undefined);
    const db = fakeDb([[row], [], []]);
    const r = await reconcileLostInteractionWakes(db, wake, new Date(10_000_000));
    expect(r.retried).toBe(1);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a1", idempotencyKey: "interaction-pending-retry:i1:1" }));
  });
  it("non fa nulla se c'è già un giro dopo la creazione", async () => {
    const wake = vi.fn(async () => undefined);
    const r = await reconcileLostInteractionWakes(fakeDb([[row], [{ id: "r" }]]), wake, new Date(10_000_000));
    expect(r.skipped).toBe(1);
    expect(wake).not.toHaveBeenCalled();
  });
  it("dopo i tentativi passa al manager", async () => {
    const wake = vi.fn(async () => undefined);
    const attempts = Array.from({ length: LOST_INTERACTION_WAKE_MAX_RETRIES }, () => ({ createdAt: new Date(0) }));
    const r = await reconcileLostInteractionWakes(fakeDb([[row], [], attempts, [{ id: "m1" }], []]), wake, new Date(10_000_000));
    expect(r.reassigned).toBe(1);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ agentId: "m1", reason: "fallback_reviewer" }));
  });
});
