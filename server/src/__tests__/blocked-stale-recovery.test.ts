import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  agentRuntimeState,
  budgetPolicies,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issueRelations,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "ok",
        provider: "test",
        model: "test-model",
      })),
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import {
  BLOCKED_STALE_RECOVERY_ACTION,
  BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON,
  BLOCKED_BLOCKER_STALE_WAKE_REASON,
  BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON,
  classifyBlockedIssue,
  readBlockedRecoveryConfig,
  reconcileBlockedStaleIssues,
  resetBlockedStaleRecoveryClock,
  BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION,
} from "../services/recovery/blocked-stale-recovery.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("classifyBlockedIssue", () => {
  const base = { assigneeAgentId: "a", assigneeUserId: null, unblockDescriptor: null, hasPendingWait: false };
  const now = new Date("2026-12-24T10:00:00Z");
  const fresh = new Date(now.getTime() - HOUR);
  it("A: tutti i bloccanti chiusi e pronti", () => {
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [{ status: "done", assigneeAgentId: "x", assigneeUserId: null, updatedAt: fresh }] }, now, 3 * DAY).kind).toBe("blockers_resolved");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [{ status: "cancelled", assigneeAgentId: null, assigneeUserId: null, updatedAt: fresh }] }, now, 3 * DAY).kind).toBe("blockers_resolved");
  });
  it("A non scatta se la dipendenza non e' pronta", () => {
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [{ status: "done", assigneeAgentId: null, assigneeUserId: null, updatedAt: fresh }] }, now, 3 * DAY).kind).toBe("skip");
  });
  it("B: nessun bloccante", () => {
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [] }, now, 3 * DAY).kind).toBe("no_live_blocker");
  });
  it("un bloccante a sua volta blocked e senza agente e' un caso C", () => {
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [{ status: "blocked", assigneeAgentId: null, assigneeUserId: null, updatedAt: fresh }] }, now, 3 * DAY).kind).toBe("blocker_stale");
  });
  it("B non scatta con descrittore con owner (agente, utente, board) o attesa pendente", () => {
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: { owner: { agentId: "9" }, action: "x" } }, now, 3 * DAY).kind).toBe("skip");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: { owner: { userId: "9" }, action: "x" } }, now, 3 * DAY).kind).toBe("skip");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: { owner: "board", action: "x" } }, now, 3 * DAY).kind).toBe("skip");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], hasPendingWait: true }, now, 3 * DAY).kind).toBe("skip");
  });
  it("B: descrittore il cui owner e' lo stesso assegnatario scade dopo 24h e poi si sveglia", () => {
    const selfOwned = { owner: { agentId: "a" }, action: "x" };
    const old = new Date(now.getTime() - 2 * DAY);
    const recent = new Date(now.getTime() - HOUR);
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: selfOwned, blockedSince: old }, now, 3 * DAY).kind).toBe("no_live_blocker");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: selfOwned, blockedSince: null }, now, 3 * DAY).kind).toBe("no_live_blocker");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: selfOwned, blockedSince: recent }, now, 3 * DAY).kind).toBe("skip");
    // owner di un altro agente, di un utente o board: resta un'attesa dichiarata anche se vecchia
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: { owner: { agentId: "9" }, action: "x" }, blockedSince: old }, now, 3 * DAY).kind).toBe("skip");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], unblockDescriptor: { owner: "board", action: "x" }, blockedSince: old }, now, 3 * DAY).kind).toBe("skip");
    // un'attesa pendente batte sempre il descrittore scaduto
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: [], hasPendingWait: true, unblockDescriptor: selfOwned, blockedSince: old }, now, 3 * DAY).kind).toBe("skip");
  });
  it("A salta con descrittore con owner o con hold di esecuzione", () => {
    const closed = [{ status: "done", assigneeAgentId: null, assigneeUserId: null, updatedAt: fresh }];
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: closed, unblockDescriptor: { owner: "board", action: "x" } }, now, 3 * DAY).kind).toBe("skip");
    expect(classifyBlockedIssue({ ...base, dependencyReady: true, blockers: closed, hasExecutionHold: true }, now, 3 * DAY).kind).toBe("skip");
  });
  it("C salta se il bloccante in backlog e' gia' coperto dall'allarme dedicato", () => {
    const covered = { status: "backlog", assigneeAgentId: null, assigneeUserId: null, updatedAt: fresh, coveredByBacklogAlarm: true };
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [covered] }, now, 3 * DAY).kind).toBe("skip");
  });
  it("C: bloccante in backlog, senza agente, fermo da piu' di 3 giorni", () => {
    const live = { status: "in_progress", assigneeAgentId: "x", assigneeUserId: null, updatedAt: fresh };
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [{ ...live, status: "backlog" }] }, now, 3 * DAY).kind).toBe("blocker_stale");
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [{ ...live, assigneeAgentId: null }] }, now, 3 * DAY).kind).toBe("blocker_stale");
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [{ ...live, updatedAt: new Date(now.getTime() - 4 * DAY) }] }, now, 3 * DAY).kind).toBe("blocker_stale");
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [live] }, now, 3 * DAY).kind).toBe("skip");
  });
  it("un bloccante vivo e fresco basta a lasciar stare il task", () => {
    const live = { status: "in_progress", assigneeAgentId: "x", assigneeUserId: null, updatedAt: fresh };
    const dead = { status: "backlog", assigneeAgentId: "x", assigneeUserId: null, updatedAt: fresh };
    expect(classifyBlockedIssue({ ...base, dependencyReady: false, blockers: [live, dead] }, now, 3 * DAY).kind).toBe("skip");
  });
  it("mai utenti umani", () => {
    expect(classifyBlockedIssue({ ...base, assigneeAgentId: null, assigneeUserId: "u", dependencyReady: true, blockers: [] }, now, 3 * DAY).kind).toBe("skip");
  });
});

describe("readBlockedRecoveryConfig", () => {
  it("default acceso, 24h, 10, ogni 10 minuti", () => {
    expect(readBlockedRecoveryConfig({})).toEqual({ enabled: true, throttleMs: 24 * HOUR, limit: 10, intervalMs: 600_000 });
  });
  it("legge le variabili", () => {
    expect(readBlockedRecoveryConfig({ PAPERCLIP_BLOCKED_RECOVERY_ENABLED: "false", PAPERCLIP_BLOCKED_RECOVERY_THROTTLE_HOURS: "6", PAPERCLIP_BLOCKED_RECOVERY_LIMIT: "5", PAPERCLIP_BLOCKED_RECOVERY_INTERVAL_MINUTES: "3" })).toEqual({ enabled: false, throttleMs: 6 * HOUR, limit: 5, intervalMs: 180_000 });
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("blocked stale recovery", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-stale-recovery-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    resetBlockedStaleRecoveryClock();
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(workspaceOperations);
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(budgetPolicies);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 30_000);

  let counter = 0;

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Priya", role: "engineer", status: "idle", adapterType: "test_adapter",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    return { companyId, agentId, issuePrefix };
  }

  async function insertIssue(c: { companyId: string; issuePrefix: string }, input: {
    status: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; updatedAt?: Date; blockedTransitionAt?: Date | null; unblockDescriptor?: unknown;
  }) {
    const id = randomUUID();
    counter += 1;
    await db.insert(issues).values({
      id, companyId: c.companyId, title: `Sintetico ${input.status} ${counter}`, status: input.status, priority: "medium",
      assigneeAgentId: input.assigneeAgentId ?? null, assigneeUserId: input.assigneeUserId ?? null,
      issueNumber: counter, identifier: `${c.issuePrefix}-${counter}`,
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
      ...(input.blockedTransitionAt !== undefined ? { blockedTransitionAt: input.blockedTransitionAt } : {}),
      ...(input.unblockDescriptor !== undefined ? { unblockDescriptor: input.unblockDescriptor as any } : {}),
    });
    return id;
  }

  async function block(c: { companyId: string }, blockerId: string, dependentId: string) {
    await db.insert(issueRelations).values({ companyId: c.companyId, issueId: blockerId, relatedIssueId: dependentId, type: "blocks" });
  }

  function fakeWakeups() {
    const calls: Array<{ agentId: string; opts: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, opts?: Record<string, any>) => {
      calls.push({ agentId, opts: opts ?? {} });
      return { id: randomUUID() } as any;
    });
    return { calls, enqueueWakeup };
  }

  const readIssue = (id: string) => db.select().from(issues).where(eq(issues.id, id)).then((r) => r[0]!);
  const comments = (id: string) => db.select().from(issueComments).where(eq(issueComments.issueId, id));
  const T0 = new Date("2026-12-24T10:00:00Z");
  const OPTS = { now: T0, intervalMs: 0, limit: 50, throttleMs: 24 * HOUR, staleBlockerMs: 3 * DAY, enabled: true };

  it("A: bloccanti chiusi -> todo, commento, wake", async () => {
    const c = await seedCompany();
    const done = await insertIssue(c, { status: "done" });
    const cancelled = await insertIssue(c, { status: "cancelled" });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - 5 * DAY) });
    await block(c, done, dep);
    await block(c, cancelled, dep);
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.unblocked).toBe(1);
    expect((await readIssue(dep)).status).toBe("todo");
    expect((await comments(dep)).length).toBe(1);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.opts.reason).toBe(BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON);
    expect(w.calls[0]!.agentId).toBe(c.agentId);
  });

  it("A: un bloccante ancora aperto e vivo non sblocca", async () => {
    const c = await seedCompany();
    const done = await insertIssue(c, { status: "done" });
    const open = await insertIssue(c, { status: "in_progress", assigneeAgentId: c.agentId });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, done, dep);
    await block(c, open, dep);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect((await readIssue(dep)).status).toBe("blocked");
    expect(w.calls).toHaveLength(0);
  });

  it("B: nessun bloccante -> wake senza cambiare stato", async () => {
    const c = await seedCompany();
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.woken).toBe(1);
    expect((await readIssue(dep)).status).toBe("blocked");
    expect(w.calls[0]!.opts.reason).toBe(BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON);
  });

  it("B: descrittore con owner (board o agente) -> niente", async () => {
    const c = await seedCompany();
    const a = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, unblockDescriptor: { owner: "board", action: "Rivedi" } });
    const b = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - HOUR), unblockDescriptor: { owner: { agentId: c.agentId }, action: "Rivedi" } });
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(0);
    expect(a).not.toBe(b);
  });

  it("B: descrittore con owner l'assegnatario fermo da piu' di 24h -> wake; recente -> niente", async () => {
    const c = await seedCompany();
    const old = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - 3 * DAY), unblockDescriptor: { owner: { agentId: c.agentId }, action: "Riprendi" } });
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - HOUR), unblockDescriptor: { owner: { agentId: c.agentId }, action: "Riprendi" } });
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.woken).toBe(1);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.opts.payload.dependentIssueId).toBe(old);
  });

  it("B: interazione pendente -> niente", async () => {
    const c = await seedCompany();
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await db.insert(issueThreadInteractions).values({
      companyId: c.companyId, issueId: dep, kind: "request_confirmation", status: "pending", continuationPolicy: "wake_assignee", payload: {},
    } as any);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(0);
  });

  it("C: bloccante in backlog -> commento sul bloccante e wake all'agente del task bloccato", async () => {
    const c = await seedCompany();
    const blocker = await insertIssue(c, { status: "backlog" });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.blockerStale).toBe(1);
    expect((await comments(blocker)).length).toBe(1);
    expect(w.calls[0]!.agentId).toBe(c.agentId);
    expect(w.calls[0]!.opts.reason).toBe(BLOCKED_BLOCKER_STALE_WAKE_REASON);
    expect(w.calls[0]!.opts.contextSnapshot.commentId).toEqual(expect.any(String));
    expect(w.calls[0]!.opts.payload.commentId).toEqual(expect.any(String));
  });

  it("C: bloccante fermo da piu' di 3 giorni con agente -> wake all'agente del bloccante", async () => {
    const c = await seedCompany();
    const other = await seedCompany();
    // stesso company per l'agente del bloccante
    const blockerAgent = randomUUID();
    await db.insert(agents).values({
      id: blockerAgent, companyId: c.companyId, name: "Marco", role: "engineer", status: "idle", adapterType: "test_adapter",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    void other;
    const blocker = await insertIssue(c, { status: "in_progress", assigneeAgentId: blockerAgent, updatedAt: new Date(T0.getTime() - 4 * DAY) });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls[0]!.agentId).toBe(blockerAgent);
    const onBlocker = await comments(blocker);
    expect(onBlocker.length).toBe(1);
    expect(w.calls[0]!.opts.contextSnapshot.commentId).toBe(onBlocker[0]!.id);
  });

  it("C: bloccante vivo e recente -> niente", async () => {
    const c = await seedCompany();
    const blocker = await insertIssue(c, { status: "in_progress", assigneeAgentId: c.agentId, updatedAt: new Date(T0.getTime() - HOUR) });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(0);
  });

  it("bloccante aperto ma nascosto: conta come bloccante, niente wake ne' commento", async () => {
    const c = await seedCompany();
    const blocker = await insertIssue(c, { status: "in_progress", assigneeAgentId: c.agentId, updatedAt: new Date(T0.getTime() - HOUR) });
    await db.update(issues).set({ hiddenAt: new Date(T0.getTime() - DAY) }).where(eq(issues.id, blocker));
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(0);
    expect((await comments(dep)).length).toBe(0);
    expect((await readIssue(dep)).status).toBe("blocked");
  });

  it("throttle: secondo giro entro 24h non risveglia, dopo 24h si", async () => {
    const c = await seedCompany();
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    const second = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, now: new Date(T0.getTime() + 2 * HOUR) });
    expect(second.woken).toBe(0);
    expect(second.throttled).toBe(1);
    const third = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, now: new Date(T0.getTime() + 25 * HOUR) });
    expect(third.woken).toBe(1);
    expect(w.calls).toHaveLength(2);
  });

  it("limite per giro: al massimo N task, il resto al giro dopo", async () => {
    const c = await seedCompany();
    for (let i = 0; i < 5; i += 1) await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    const first = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, limit: 2 });
    expect(first.woken).toBe(2);
    expect(first.limitSkipped).toBe(3);
    const second = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, limit: 2 });
    expect(second.woken).toBe(2);
    expect(new Set(w.calls.map((x) => x.opts.payload.issueId)).size).toBe(4);
  });

  it("mai task assegnati a utenti umani", async () => {
    const c = await seedCompany();
    await insertIssue(c, { status: "blocked", assigneeUserId: "utente-1" });
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.checked).toBe(0);
    expect(w.calls).toHaveLength(0);
  });

  it("interruttore spento: non fa nulla", async () => {
    const c = await seedCompany();
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, enabled: false });
    expect(r.woken).toBe(0);
    expect(w.calls).toHaveLength(0);
  });

  it("enqueueWakeup che lancia: 3 giri, un solo commento", async () => {
    const c = await seedCompany();
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const boom = vi.fn(async () => { throw new Error("agent.not_invokable"); });
    for (let i = 0; i < 3; i += 1) {
      const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: boom as any }, { ...OPTS, now: new Date(T0.getTime() + i * 10 * 60_000) });
      expect(r.failed).toBe(0);
    }
    expect((await comments(dep)).length).toBe(1);
  });

  it("agenti in pausa o terminati non sono candidati", async () => {
    const c = await seedCompany();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, c.agentId));
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(r.checked).toBe(0);
    expect(w.calls).toHaveLength(0);
  });

  it("C: agente del bloccante in pausa -> ripiega sul task bloccato", async () => {
    const c = await seedCompany();
    const paused = randomUUID();
    await db.insert(agents).values({
      id: paused, companyId: c.companyId, name: "Fermo", role: "engineer", status: "paused", adapterType: "test_adapter",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const blocker = await insertIssue(c, { status: "in_progress", assigneeAgentId: paused, updatedAt: new Date(T0.getTime() - 4 * DAY) });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.agentId).toBe(c.agentId);
    expect((await comments(dep)).length).toBe(1);
  });

  it("tetto ai tentativi: dopo 2 marchi una sola escalation al responsabile, poi silenzio", async () => {
    const c = await seedCompany();
    const boss = randomUUID();
    await db.insert(agents).values({
      id: boss, companyId: c.companyId, name: "Capo", role: "cto", status: "idle", adapterType: "test_adapter",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.update(agents).set({ reportsTo: boss }).where(eq(agents.id, c.agentId));
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - 10 * DAY) });
    const w = fakeWakeups();
    const run = (h: number) => reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, now: new Date(T0.getTime() + h * HOUR) });
    await run(0);
    await run(25);
    const third = await run(50);
    expect(third.escalated).toBe(1);
    expect(w.calls.at(-1)!.agentId).toBe(boss);
    const fourth = await run(80);
    expect(fourth.exhaustedSilenced).toBe(1);
    expect(w.calls).toHaveLength(3);
    const ex = await db.select().from(activityLog).where(eq(activityLog.action, BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION));
    expect(ex).toHaveLength(1);
    expect((await comments(dep)).length).toBe(3);
  });

  it("tetto ai tentativi senza responsabile: solo il log, nessun wake", async () => {
    const c = await seedCompany();
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId, blockedTransitionAt: new Date(T0.getTime() - 10 * DAY) });
    const w = fakeWakeups();
    const run = (h: number) => reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...OPTS, now: new Date(T0.getTime() + h * HOUR) });
    await run(0); await run(25);
    const r = await run(50);
    expect(r.escalated).toBe(1);
    expect(w.calls).toHaveLength(2);
  });

  it("C: un bloccante condiviso riceve un solo commento", async () => {
    const c = await seedCompany();
    const blocker = await insertIssue(c, { status: "backlog" });
    const d1 = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const d2 = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, d1);
    await block(c, blocker, d2);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect((await comments(blocker)).length).toBe(1);
    expect(w.calls).toHaveLength(2);
  });

  it("C: bloccante in backlog gia' coperto dall'allarme dedicato -> niente", async () => {
    const c = await seedCompany();
    const blocker = await insertIssue(c, { status: "backlog" });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    await db.insert(activityLog).values({
      companyId: c.companyId, actorType: "system", actorId: "issue_blocker_backlog_alarm",
      action: "issue.blocker_backlog_alarm_wake_queued", entityType: "issue", entityId: dep,
      details: { blockerIssueId: blocker },
    } as any);
    const w = fakeWakeups();
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, OPTS);
    expect(w.calls).toHaveLength(0);
    expect((await comments(blocker)).length).toBe(0);
  });

  it("passaggio al massimo ogni 10 minuti", async () => {
    const c = await seedCompany();
    await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const w = fakeWakeups();
    const o = { ...OPTS, intervalMs: 10 * 60_000, throttleMs: 1 };
    await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, o);
    const r = await reconcileBlockedStaleIssues(db, { enqueueWakeup: w.enqueueWakeup }, { ...o, now: new Date(T0.getTime() + 60_000) });
    expect(r.intervalSkipped).toBe(1);
  });

  it("il wake di C passa l'admission reale di heartbeat e non finisce skipped issue_dependencies_blocked", async () => {
    const c = await seedCompany();
    await db.update(companies).set({ defaultResponsibleUserId: "responsible-user" }).where(eq(companies.id, c.companyId));
    const blocker = await insertIssue(c, { status: "backlog" });
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    await block(c, blocker, dep);
    const hb = heartbeatService(db);
    const r = await hb.reconcileBlockedStaleIssues({ now: T0 });
    expect(r.blockerStale).toBe(1);
    const reqs = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, c.agentId));
    const mine = reqs.filter((q) => q.reason === BLOCKED_BLOCKER_STALE_WAKE_REASON);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.status).not.toBe("skipped");
    expect(JSON.stringify(reqs)).not.toContain("issue_dependencies_blocked");
    await hb.drainActiveRunExecutions();
  });

  it("wake rifiutato: il giro e' marcato lo stesso, niente commenti ripetuti", async () => {
    const c = await seedCompany();
    const dep = await insertIssue(c, { status: "blocked", assigneeAgentId: c.agentId });
    const none = vi.fn(async () => null);
    const r1 = await reconcileBlockedStaleIssues(db, { enqueueWakeup: none as any }, OPTS);
    expect(r1.wakeDeferred).toBe(1);
    const r2 = await reconcileBlockedStaleIssues(db, { enqueueWakeup: none as any }, { ...OPTS, now: new Date(T0.getTime() + HOUR) });
    expect(r2.throttled).toBe(1);
    expect((await comments(dep)).length).toBe(1);
    const marks = await db.select().from(activityLog).where(eq(activityLog.action, BLOCKED_STALE_RECOVERY_ACTION));
    expect(marks).toHaveLength(1);
  });
});
