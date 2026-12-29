import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { sweepDeliberateWaitDeadlines } from "../services/recovery/deliberate-wait-deadline.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const NOW = new Date("2026-12-05T12:00:00.000Z");
const PAST = new Date("2026-12-01T16:18:09.873Z");
const FUTURE = new Date("2026-12-05T13:00:00.000Z");

describeEmbeddedPostgres("deliberate wait deadline monitor", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-deliberate-wait-deadline-");
    db = createDb(tempDb.connectionString);
  }, 180_000);

  afterEach(async () => {
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(opts: { managerReportsToNull?: boolean } = {}) {
    const companyId = randomUUID();
    const directionId = randomUUID();
    const managerId = randomUUID();
    const workerId = randomUUID();
    const fallbackId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Co", issuePrefix: `T${randomUUID().slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const base = { companyId, status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} };
    await db.insert(agents).values({ ...base, id: directionId, name: "Direzione", role: "ceo" });
    await db.insert(agents).values({ ...base, id: fallbackId, name: "Direzione Codex", role: "ceo" });
    await db.insert(agents).values({ ...base, id: managerId, name: "Lead", role: "cto", reportsTo: opts.managerReportsToNull ? null : directionId });
    await db.insert(agents).values({ ...base, id: workerId, name: "Dev", role: "engineer", reportsTo: managerId });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Task", status: "todo", priority: "medium",
      assigneeAgentId: workerId, issueNumber: 1, identifier: `T-${randomUUID().slice(0, 8)}`,
    });
    return { companyId, directionId, managerId, workerId, fallbackId, issueId };
  }

  async function seedRun(companyId: string, agentId: string, status: string) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status, invocationSource: "automation", triggerDetail: "system", contextSnapshot: {},
    }).returning();
    return run!.id;
  }

  async function seedAction(s: Awaited<ReturnType<typeof seed>>, over: Record<string, unknown> = {}) {
    const [row] = await db.insert(issueRecoveryActions).values({
      companyId: s.companyId, sourceIssueId: s.issueId, kind: "deliberate_wait_without_target", status: "active",
      ownerType: "agent", ownerAgentId: s.workerId, previousOwnerAgentId: s.workerId, returnOwnerAgentId: s.workerId,
      cause: "deliberate_wait_without_target", fingerprint: `fp-${randomUUID()}`, evidence: {},
      nextAction: "The original owner must replace the parked summary with a durable disposition.",
      wakePolicy: { type: "bounded_owner_disposition_repair", attempt: 2, maxAttempts: 2 },
      attemptCount: 2, maxAttempts: 2, timeoutAt: PAST, createdAt: PAST, ...over,
    }).returning();
    return row!;
  }

  const sweep = (s: Awaited<ReturnType<typeof seed>>, over: Record<string, unknown> = {}) =>
    sweepDeliberateWaitDeadlines(db, {
      companyId: s.companyId, now: NOW, fallbackAgentId: s.fallbackId,
      isAgentInvokable: async () => true, hasLiveTarget: async () => false, wakeOwner: async () => {},
      ...over,
    });

  async function reload(id: string) {
    return db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id)).then((r) => r[0]!);
  }

  function expectEscalatedTo(row: Awaited<ReturnType<typeof reload>>, ownerId: string) {
    expect(row.status).toBe("active");
    expect(row.ownerType).toBe("agent");
    expect(row.ownerAgentId).toBe(ownerId);
    expect(row.nextAction).toMatch(/disposition/i);
    const deadline = (row.evidence as { internalDeadlineAt?: string }).internalDeadlineAt;
    expect(new Date(deadline!).getTime()).toBeGreaterThan(NOW.getTime());
    expect((row.wakePolicy as { type?: string }).type).toBe("deadline_escalation");
  }

  it("escalates to reportsTo when the scheduled retry was cancelled (AGE-4525 shape)", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "cancelled");
    const action = await seedAction(s, { wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: runId } });
    const result = await sweep(s);
    expect(result.escalated).toBe(1);
    const row = await reload(action.id);
    expectEscalatedTo(row, s.managerId);
    expect(row.previousOwnerAgentId).toBe(s.workerId);
    expect(row.returnOwnerAgentId).toBe(s.workerId);
  });

  it("escalates when the repair run succeeded without a disposition", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "succeeded");
    const action = await seedAction(s, { wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: runId } });
    expect((await sweep(s)).escalated).toBe(1);
    expectEscalatedTo(await reload(action.id), s.managerId);
  });

  it("escalates a queued run past its deadline but waits for one still inside it", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "queued");
    const policy = { type: "bounded_owner_disposition_repair", scheduledRunId: runId };
    const expired = await seedAction(s, { wakePolicy: policy, timeoutAt: PAST });
    expect((await sweep(s)).escalated).toBe(1);
    expectEscalatedTo(await reload(expired.id), s.managerId);

    const s2 = await seed();
    const run2 = await seedRun(s2.companyId, s2.workerId, "queued");
    const created = new Date(NOW.getTime() - 5 * 60 * 1000);
    const waiting = await seedAction(s2, {
      wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: run2 }, timeoutAt: FUTURE,
      createdAt: created,
    });
    const result = await sweep(s2);
    expect(result.escalated).toBe(0);
    const row = await reload(waiting.id);
    expect(row.ownerAgentId).toBe(s2.workerId);
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime())
      .toBe(created.getTime() + 15 * 60 * 1000);
  });

  it("AGE-12513: escalates a queued retry 15 minutes after classification even if the retry is scheduled later", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "queued");
    const action = await seedAction(s, {
      wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: runId },
      timeoutAt: FUTURE, createdAt: new Date(NOW.getTime() - 16 * 60 * 1000),
    });
    expect((await sweep(s)).escalated).toBe(1);
    const row = await reload(action.id);
    expectEscalatedTo(row, s.managerId);
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime())
      .toBe(NOW.getTime() + 15 * 60 * 1000);
  });

  it("AGE-12513: arms a fresh action at classification + 15 minutes and does not escalate before", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "queued");
    const created = new Date(NOW.getTime() - 5 * 60 * 1000);
    const action = await seedAction(s, {
      wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: runId },
      timeoutAt: FUTURE, createdAt: created,
    });
    const result = await sweep(s);
    expect(result.escalated).toBe(0);
    const row = await reload(action.id);
    expect(row.ownerAgentId).toBe(s.workerId);
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime())
      .toBe(created.getTime() + 15 * 60 * 1000);
  });

  it("reconciles a legacy two-hour deadline after the original 15-minute window", async () => {
    const s = await seed();
    const runId = await seedRun(s.companyId, s.workerId, "queued");
    const action = await seedAction(s, {
      wakePolicy: { type: "bounded_owner_disposition_repair", scheduledRunId: runId },
      createdAt: new Date(NOW.getTime() - 16 * 60 * 1000),
      timeoutAt: FUTURE,
      evidence: { internalDeadlineAt: new Date(NOW.getTime() + 2 * 60 * 60 * 1000).toISOString() },
    });
    expect((await sweep(s)).escalated).toBe(1);
    expectEscalatedTo(await reload(action.id), s.managerId);
  });

  it("shortens a legacy deadline without moving the owner before 15 minutes", async () => {
    const s = await seed();
    const created = new Date(NOW.getTime() - 5 * 60 * 1000);
    const action = await seedAction(s, {
      createdAt: created,
      timeoutAt: FUTURE,
      evidence: { internalDeadlineAt: new Date(NOW.getTime() + 2 * 60 * 60 * 1000).toISOString() },
    });
    const result = await sweep(s);
    expect(result.escalated).toBe(0);
    expect(result.armed).toBe(1);
    const row = await reload(action.id);
    expect(row.ownerAgentId).toBe(s.workerId);
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime())
      .toBe(created.getTime() + 15 * 60 * 1000);
    expect((await sweep(s)).armed).toBe(0);
  });

  it("resolves instead of escalating when the source has a valid target", async () => {
    const s = await seed();
    const action = await seedAction(s);
    const result = await sweep(s, { hasLiveTarget: async () => true });
    expect(result.escalated).toBe(0);
    expect(result.covered).toBe(1);
    const row = await reload(action.id);
    expect(row.status).toBe("resolved");
    expect(row.outcome).toBe("restored");
    expect(row.ownerAgentId).toBe(s.workerId);
  });

  it("escalates once when two servers sweep concurrently", async () => {
    const s = await seed();
    const action = await seedAction(s);
    let wakes = 0;
    const opts = { wakeOwner: async () => { wakes += 1; } };
    const [a, b] = await Promise.all([sweep(s, opts), sweep(s, opts)]);
    expect(a.escalated + b.escalated).toBe(1);
    expect(wakes).toBe(1);
    expectEscalatedTo(await reload(action.id), s.managerId);
    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, s.companyId), eq(activityLog.action, "issue.deliberate_wait_deadline_escalated"),
    ));
    expect(audit).toHaveLength(1);
  });

  it("is a no-op on a second pass until the new deadline expires", async () => {
    const s = await seed();
    const action = await seedAction(s);
    await sweep(s);
    const before = await reload(action.id);
    const again = await sweep(s);
    expect(again.escalated).toBe(0);
    expect((await reload(action.id)).updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("walks up the chain when the new owner also lets the deadline expire", async () => {
    const s = await seed();
    const action = await seedAction(s);
    await sweep(s);
    const later = new Date(NOW.getTime() + 3 * 60 * 60 * 1000);
    expect((await sweep(s, { now: later })).escalated).toBe(1);
    expectEscalatedTo(await reload(action.id), s.directionId);
  });

  it("uses the configured fallback agent when reportsTo is null, with an audit event", async () => {
    const s = await seed({ managerReportsToNull: true });
    const action = await seedAction(s, { ownerAgentId: s.managerId, previousOwnerAgentId: s.managerId });
    expect((await sweep(s)).escalated).toBe(1);
    expectEscalatedTo(await reload(action.id), s.fallbackId);
    const audit = await db.select().from(activityLog).where(eq(activityLog.action, "issue.deliberate_wait_fallback_owner"));
    expect(audit).toHaveLength(1);
  });

  it("keeps a board owner with a deadline when no agent can take it", async () => {
    const s = await seed({ managerReportsToNull: true });
    const action = await seedAction(s, { ownerAgentId: s.managerId });
    await sweep(s, { fallbackAgentId: null });
    const row = await reload(action.id);
    expect(row.ownerType).toBe("board");
    expect(row.timeoutAt ?? new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt)).toBeTruthy();
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("migrates a board-owned action without deadline to the source assignee's manager", async () => {
    const s = await seed();
    const action = await seedAction(s, {
      ownerType: "board", ownerAgentId: null, timeoutAt: null, wakePolicy: { type: "board_escalation" }, maxAttempts: null,
    });
    expect((await sweep(s)).escalated).toBe(1);
    expectEscalatedTo(await reload(action.id), s.managerId);
  });

  it("never takes a fallback agent from another company: no owner change, no wake", async () => {
    const a = await seed({ managerReportsToNull: true });
    const b = await seed();
    const action = await seedAction(a, { ownerAgentId: a.managerId });
    const woken: string[] = [];
    await sweep(a, { fallbackAgentId: b.directionId, wakeOwner: async (id: string) => { woken.push(id); } });
    const row = await reload(action.id);
    expect(row.ownerAgentId).not.toBe(b.directionId);
    expect(row.ownerType).toBe("board");
    // Parked on the board, the source assignee (same company) is woken; never the other company's agent.
    expect(woken).toEqual([a.workerId]);
    expect(new Date((row.evidence as { internalDeadlineAt: string }).internalDeadlineAt).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("wakes the source assignee when parking on the board and again on every re-arm (AGE-11246)", async () => {
    const s = await seed({ managerReportsToNull: true });
    const action = await seedAction(s, { ownerAgentId: s.managerId });
    const woken: string[] = [];
    const wakeOwner = async (id: string) => { woken.push(id); };
    await sweep(s, { fallbackAgentId: null, wakeOwner });
    expect(woken).toEqual([s.workerId]);
    const parked = await reload(action.id);
    expect(parked.ownerType).toBe("board");
    const later = new Date(NOW.getTime() + 3 * 60 * 60 * 1000);
    await sweep(s, { fallbackAgentId: null, wakeOwner, now: later });
    expect(woken).toEqual([s.workerId, s.workerId]);
  });

  it("does not wake a non-invokable source assignee when parking on the board", async () => {
    const s = await seed({ managerReportsToNull: true });
    await seedAction(s, { ownerAgentId: s.managerId });
    const woken: string[] = [];
    await sweep(s, { fallbackAgentId: null, isAgentInvokable: async () => false, wakeOwner: async (id: string) => { woken.push(id); } });
    expect(woken).toEqual([]);
  });
});
