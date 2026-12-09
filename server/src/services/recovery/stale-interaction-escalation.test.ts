import { describe, expect, it, vi } from "vitest";
import { reconcileStaleInteractions, shouldEscalate, STALE_INTERACTION_AFTER_MS } from "./stale-interaction-escalation.js";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date(10 * DAY);

// Coda di risposte: select(candidati), select(commenti), select(giri), select(manager), poi update/insert.
function fakeDb(steps: unknown[][]) {
  const queue = [...steps];
  const calls = { updates: 0, inserts: 0 };
  const chain: any = {
    from: () => chain, innerJoin: () => chain, where: () => chain, orderBy: () => chain, set: () => chain,
    limit: () => chain, offset: () => chain, values: () => chain, returning: () => chain,
    then: (res: any, rej?: any) => Promise.resolve(queue.shift() ?? []).then(res, rej),
  };
  return {
    db: { select: () => chain, update: () => { calls.updates += 1; return chain; }, insert: () => { calls.inserts += 1; return chain; } } as any,
    calls,
  };
}
const row = (createdAt: Date) => ({ id: "i1", issueId: "t1", companyId: "c", kind: "ask_user_questions", addresseeAgentId: "a1", createdAt });

describe("shouldEscalate", () => {
  const base = { now, openedAt: new Date(0), level: 0, lastEscalationAt: null, addresseeHadRunSinceReference: true };
  it("più di 3 giorni con giro: sì", () => expect(shouldEscalate(base)).toBe(true));
  it("meno di 3 giorni: no", () => expect(shouldEscalate({ ...base, openedAt: new Date(now.getTime() - STALE_INTERACTION_AFTER_MS + 1000) })).toBe(false));
  it("senza giro: no", () => expect(shouldEscalate({ ...base, addresseeHadRunSinceReference: false })).toBe(false));
  it("livello 2 raggiunto: si ferma", () => expect(shouldEscalate({ ...base, level: 2 })).toBe(false));
  it("livello 1: aspetta altri 3 giorni dall'escalation", () => {
    expect(shouldEscalate({ ...base, level: 1, lastEscalationAt: new Date(now.getTime() - DAY) })).toBe(false);
    expect(shouldEscalate({ ...base, level: 1, lastEscalationAt: new Date(now.getTime() - 4 * DAY) })).toBe(true);
  });
});

describe("reconcileStaleInteractions", () => {
  it("domanda >3 giorni con giro: passa al manager, task stalled, commento e wake", async () => {
    const wake = vi.fn(async () => undefined);
    // candidati, commenti(0), giri(1), manager, update interazione(returning), update issue, insert, cleanup
    const { db, calls } = fakeDb([[row(new Date(0))], [], [{ id: "r" }], [{ id: "m1" }], [{ id: "i1" }]]);
    const r = await reconcileStaleInteractions(db, wake, now);
    expect(r.escalated).toBe(1);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ agentId: "m1", level: 1, idempotencyKey: "interaction-stale-escalation:i1:1" }));
    expect(calls.inserts).toBe(1);
    expect(calls.updates).toBe(3); // interazione, issue stalled, pulizia
  });
  it("senza giro dell'interlocutore: nessun cambio", async () => {
    const wake = vi.fn(async () => undefined);
    const { db, calls } = fakeDb([[row(new Date(0))], [], []]);
    const r = await reconcileStaleInteractions(db, wake, now);
    expect(r.escalated).toBe(0);
    expect(wake).not.toHaveBeenCalled();
    expect(calls.inserts).toBe(0);
  });
  it("domanda <3 giorni: nessun cambio (il filtro SQL non la restituisce)", async () => {
    const wake = vi.fn(async () => undefined);
    const { db } = fakeDb([[]]);
    expect((await reconcileStaleInteractions(db, wake, now)).checked).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });
  it("interlocutore umano: escluso dal filtro, nessun cambio", async () => {
    const wake = vi.fn(async () => undefined);
    const { db } = fakeDb([[]]);
    const r = await reconcileStaleInteractions(db, wake, now);
    expect(r.escalated).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });
  it("già escalata due volte: si ferma", async () => {
    const wake = vi.fn(async () => undefined);
    const { db } = fakeDb([[row(new Date(0))], [{ createdAt: new Date(DAY) }, { createdAt: new Date(5 * DAY) }]]);
    const r = await reconcileStaleInteractions(db, wake, now);
    expect(r.escalated).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });
  it("già escalata a livello 1 da meno di 3 giorni: non ripete", async () => {
    const wake = vi.fn(async () => undefined);
    const { db } = fakeDb([[row(new Date(0))], [{ createdAt: new Date(9 * DAY) }]]);
    expect((await reconcileStaleInteractions(db, wake, now)).escalated).toBe(0);
    expect(wake).not.toHaveBeenCalled();
  });
});
