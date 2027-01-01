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
  BACKLOG_BLOCKER_ALARM_ACTIVITY_ACTION,
  BACKLOG_BLOCKER_ALARM_THRESHOLD_MS,
  BACKLOG_BLOCKER_ALARM_WAKE_REASON,
  reconcileBacklogBlockerAlarms,
} from "../services/recovery/backlog-blocker-alarm.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres backlog blocker alarm tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const HOUR = 60 * 60 * 1000;

describeEmbeddedPostgres("backlog blocker alarm", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-backlog-blocker-alarm-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(workspaceOperations);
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

  let issueCounter = 0;

  async function seedCompany() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: randomUUID(),
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Priya",
      role: "engineer",
      status: "idle",
      adapterType: "test_adapter",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    return { companyId, agentId, issuePrefix };
  }

  async function insertIssue(input: {
    companyId: string;
    issuePrefix: string;
    status: string;
    assigneeAgentId?: string | null;
    backlogEnteredAt?: Date | null;
  }) {
    const id = randomUUID();
    issueCounter += 1;
    await db.insert(issues).values({
      id,
      companyId: input.companyId,
      title: `Synthetic ${input.status} ${issueCounter}`,
      status: input.status,
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId ?? null,
      issueNumber: issueCounter,
      identifier: `${input.issuePrefix}-${issueCounter}`,
      ...(input.backlogEnteredAt !== undefined ? { backlogEnteredAt: input.backlogEnteredAt } : {}),
    });
    return id;
  }

  async function seedChain(opts: {
    backlogEnteredAt: Date;
    dependentAssignee?: "agent" | "none" | "foreign_agent";
  }) {
    const { companyId, agentId, issuePrefix } = await seedCompany();
    let assigneeAgentId: string | null = agentId;
    if (opts.dependentAssignee === "none") assigneeAgentId = null;
    if (opts.dependentAssignee === "foreign_agent") {
      assigneeAgentId = (await seedCompany()).agentId;
    }
    const blockerIssueId = await insertIssue({
      companyId,
      issuePrefix,
      status: "backlog",
      backlogEnteredAt: opts.backlogEnteredAt,
    });
    const dependentIssueId = await insertIssue({
      companyId,
      issuePrefix,
      status: "blocked",
      assigneeAgentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: dependentIssueId,
      type: "blocks",
    });
    return { companyId, agentId, issuePrefix, blockerIssueId, dependentIssueId };
  }

  function fakeWakeups() {
    const calls: Array<{ agentId: string; opts: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, opts?: Record<string, any>) => {
      calls.push({ agentId, opts: opts ?? {} });
      return { id: randomUUID() } as any;
    });
    return { calls, enqueueWakeup };
  }

  async function readIssue(id: string) {
    return db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0]!);
  }

  describe("backlog_entered_at", () => {
    it("is set on entry into backlog, kept while in backlog and cleared on exit", async () => {
      const { companyId, issuePrefix } = await seedCompany();
      const id = await insertIssue({ companyId, issuePrefix, status: "todo" });
      expect((await readIssue(id)).backlogEnteredAt).toBeNull();

      await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, id));
      const entered = (await readIssue(id)).backlogEnteredAt;
      expect(entered).toBeInstanceOf(Date);

      await db.update(issues).set({ title: "renamed" }).where(eq(issues.id, id));
      expect((await readIssue(id)).backlogEnteredAt?.getTime()).toBe(entered!.getTime());

      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, id));
      expect((await readIssue(id)).backlogEnteredAt).toBeNull();
    });

    it("is set when an issue is created directly in backlog", async () => {
      const { companyId, issuePrefix } = await seedCompany();
      const id = await insertIssue({ companyId, issuePrefix, status: "backlog" });
      expect((await readIssue(id)).backlogEnteredAt).toBeInstanceOf(Date);
    });
  });

  describe("periodic pass", () => {
    it("does not alarm a blocker in backlog for less than 3 hours", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      await seedChain({ backlogEnteredAt: new Date(now.getTime() - BACKLOG_BLOCKER_ALARM_THRESHOLD_MS + 60_000) });
      const { calls, enqueueWakeup } = fakeWakeups();

      const result = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(result.alarmed).toBe(0);
      expect(calls).toHaveLength(0);
      expect(await db.select().from(issueComments)).toHaveLength(0);
    });

    it("wakes the assigned dependent with the blocker id and reason once 3 hours have passed", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const backlogEnteredAt = new Date(now.getTime() - 5 * HOUR);
      const { agentId, blockerIssueId, dependentIssueId, issuePrefix } = await seedChain({ backlogEnteredAt });
      const { calls, enqueueWakeup } = fakeWakeups();

      const result = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(result.alarmed).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.agentId).toBe(agentId);
      expect(calls[0]!.opts.reason).toBe(BACKLOG_BLOCKER_ALARM_WAKE_REASON);
      expect(calls[0]!.opts.payload).toMatchObject({
        issueId: dependentIssueId,
        blockerIssueId,
        backlogHours: 5,
      });

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, dependentIssueId));
      expect(comments).toHaveLength(1);
      expect(calls[0]!.opts.payload.commentId).toBe(comments[0]!.id);
      const blocker = await readIssue(blockerIssueId);
      expect(blocker.identifier?.startsWith(issuePrefix)).toBe(true);
      expect(comments[0]!.body).toContain(blocker.identifier!);
      expect(comments[0]!.body).toContain("5 ore");
      expect(comments[0]!.body).toMatch(/rimuovi la relazione/i);
    });

    it("alarms exactly at the 3 hour threshold", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      await seedChain({ backlogEnteredAt: new Date(now.getTime() - BACKLOG_BLOCKER_ALARM_THRESHOLD_MS) });
      const { calls, enqueueWakeup } = fakeWakeups();

      await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(calls).toHaveLength(1);
    });

    it("does not duplicate on a second pass, but alarms again for a new backlog episode", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const { blockerIssueId, dependentIssueId } = await seedChain({ backlogEnteredAt: new Date(now.getTime() - 4 * HOUR) });
      const { calls, enqueueWakeup } = fakeWakeups();

      await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const second = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now: new Date(now.getTime() + HOUR) });

      expect(second.alarmed).toBe(0);
      expect(second.checked).toBe(0);
      expect(calls).toHaveLength(1);

      // Blocker leaves backlog and comes back: a new episode.
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, blockerIssueId));
      await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, blockerIssueId));
      const reentered = (await readIssue(blockerIssueId)).backlogEnteredAt!;
      const later = new Date(reentered.getTime() + BACKLOG_BLOCKER_ALARM_THRESHOLD_MS);

      const third = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now: later });

      expect(third.alarmed).toBe(1);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.opts.idempotencyKey).not.toBe(calls[0]!.opts.idempotencyKey);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, dependentIssueId))).toHaveLength(2);
      const events = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.entityId, dependentIssueId), eq(activityLog.action, BACKLOG_BLOCKER_ALARM_ACTIVITY_ACTION)));
      expect(events).toHaveLength(2);
    });

    it("does not wake a dependent without an assigned agent", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      await seedChain({ backlogEnteredAt: new Date(now.getTime() - 4 * HOUR), dependentAssignee: "none" });
      const { calls, enqueueWakeup } = fakeWakeups();

      const result = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(result.alarmed).toBe(0);
      expect(calls).toHaveLength(0);
      expect(await db.select().from(issueComments)).toHaveLength(0);
    });

    it("does not wake an assignee agent from another company", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      await seedChain({ backlogEnteredAt: new Date(now.getTime() - 4 * HOUR), dependentAssignee: "foreign_agent" });
      const { calls, enqueueWakeup } = fakeWakeups();

      const result = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(result.alarmed).toBe(0);
      expect(calls).toHaveLength(0);
    });

    it("ignores a relation whose blocker belongs to another company", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const own = await seedCompany();
      const other = await seedCompany();
      const blockerIssueId = await insertIssue({
        companyId: other.companyId,
        issuePrefix: other.issuePrefix,
        status: "backlog",
        backlogEnteredAt: new Date(now.getTime() - 4 * HOUR),
      });
      const dependentIssueId = await insertIssue({
        companyId: own.companyId,
        issuePrefix: own.issuePrefix,
        status: "blocked",
        assigneeAgentId: own.agentId,
      });
      await db.insert(issueRelations).values({
        companyId: own.companyId,
        issueId: blockerIssueId,
        relatedIssueId: dependentIssueId,
        type: "blocks",
      });
      const { calls, enqueueWakeup } = fakeWakeups();

      await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(calls).toHaveLength(0);
    });

    it("reaches candidates beyond the per-pass limit on the next pass", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const { companyId, agentId, issuePrefix, blockerIssueId } = await seedChain({
        backlogEnteredAt: new Date(now.getTime() - 4 * HOUR),
      });
      for (let i = 0; i < 200; i += 1) {
        const dependentIssueId = await insertIssue({ companyId, issuePrefix, status: "blocked", assigneeAgentId: agentId });
        await db.insert(issueRelations).values({
          companyId,
          issueId: blockerIssueId,
          relatedIssueId: dependentIssueId,
          type: "blocks",
        });
      }
      const { calls, enqueueWakeup } = fakeWakeups();

      const first = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const second = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const third = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(first.alarmed).toBe(200);
      expect(second.alarmed).toBe(1);
      expect(third.alarmed).toBe(0);
      expect(new Set(calls.map((call) => call.opts.payload.issueId)).size).toBe(201);
      expect(calls).toHaveLength(201);
      expect(await db.select().from(issueComments)).toHaveLength(201);
    }, 60_000);

    it("retries a wake that was not queued without posting a second comment", async () => {
      const now = new Date("2026-12-05T12:00:00.000Z");
      const { agentId, dependentIssueId } = await seedChain({ backlogEnteredAt: new Date(now.getTime() - 4 * HOUR) });
      const attempts: string[] = [];
      const enqueueWakeup = vi.fn(async (_agentId: string, opts: Record<string, any>) => {
        attempts.push(opts.idempotencyKey);
        if (attempts.length === 1) return null;
        if (attempts.length === 2) throw new Error("queue unavailable");
        return { id: randomUUID() } as any;
      });

      const first = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const second = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const third = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });
      const fourth = await reconcileBacklogBlockerAlarms(db, { enqueueWakeup }, { now });

      expect(first.wakeDeferred).toBe(1);
      expect(second.failed).toBe(1);
      expect(third.alarmed).toBe(1);
      expect(fourth.checked).toBe(0);
      expect(enqueueWakeup).toHaveBeenCalledTimes(3);
      expect(enqueueWakeup.mock.calls.every(([id]) => id === agentId)).toBe(true);
      expect(new Set(attempts).size).toBe(1);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, dependentIssueId))).toHaveLength(1);
    });

    it("queues a real wake through the heartbeat service", async () => {
      const now = new Date(Date.now() + 10 * HOUR);
      const { agentId, blockerIssueId, dependentIssueId } = await seedChain({ backlogEnteredAt: new Date() });

      const result = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });

      expect(result.alarmed).toBe(1);
      const wakes = await db
        .select()
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.reason, BACKLOG_BLOCKER_ALARM_WAKE_REASON)));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.status).not.toBe("skipped");
      expect(wakes[0]!.payload).toMatchObject({ issueId: dependentIssueId, blockerIssueId });

      const again = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });
      expect(again.alarmed).toBe(0);
      expect(
        await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, BACKLOG_BLOCKER_ALARM_WAKE_REASON)),
      ).toHaveLength(1);
    });

    it("keeps retrying while the real queue skips the wake, then queues it once", async () => {
      const now = new Date(Date.now() + 10 * HOUR);
      const { agentId, dependentIssueId } = await seedChain({ backlogEnteredAt: new Date() });
      const setWakeOnDemand = (wakeOnDemand: boolean) =>
        db
          .update(agents)
          .set({ runtimeConfig: { heartbeat: { wakeOnDemand, maxConcurrentRuns: 1 } } })
          .where(eq(agents.id, agentId));
      const agentWakes = () => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));

      await setWakeOnDemand(false);
      const first = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });
      expect(first.alarmed).toBe(0);
      const skipped = await agentWakes();
      expect(skipped.length).toBeGreaterThan(0);
      expect(skipped.every((wake) => wake.status === "skipped")).toBe(true);

      // The skipped row carries the episode key but is not a queued wake.
      const second = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });
      expect(second.checked).toBe(1);
      expect(second.alarmed).toBe(0);
      expect(second.alreadyAlarmed).toBe(0);

      await setWakeOnDemand(true);
      const third = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });
      expect(third.alarmed).toBe(1);
      const effective = (await agentWakes()).filter((wake) => wake.status !== "skipped");
      expect(effective).toHaveLength(1);
      expect(effective[0]!.reason).toBe(BACKLOG_BLOCKER_ALARM_WAKE_REASON);

      const fourth = await heartbeatService(db).reconcileBacklogBlockerAlarms({ now });
      expect(fourth.checked).toBe(0);
      expect((await agentWakes()).filter((wake) => wake.status !== "skipped")).toHaveLength(1);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, dependentIssueId))).toHaveLength(1);
    });
  });
});
