import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { and, eq, like } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import {
  VERIFICATION_APPROVER_MAX_WAKES,
  reconcileStrandedVerificationApprovers,
} from "./verification-approver-wake.js";

// AGE-7228 (AGE-2580): the named approver's wake was cancelled as
// `issue_assignee_changed`, the request stayed pending and the requester's
// task kept an orphaned "approval" wait. These tests drive the real dispatch
// adapter and the recovery pass against Postgres.
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("verification approver wake (AGE-7228)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-verification-approver-wake-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueRelations);
    await db.delete(issueApprovals);
    await db.delete(approvals);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const REQUESTED_AT = new Date("2026-12-04T09:57:27.000Z");
  const later = (minutes: number) => new Date(REQUESTED_AT.getTime() + minutes * 60_000);

  async function seedAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name, role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    return id;
  }

  async function seedScenario(input: { approvalStatus?: string; issueStatus?: string; boardApprover?: boolean } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix: `V${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    const requesterId = await seedAgent(companyId, "Marketing");
    const approverId = await seedAgent(companyId, "Direzione Codex");
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Revisione testi", status: input.issueStatus ?? "in_progress",
      priority: "critical", assigneeAgentId: requesterId,
    });
    const approvalId = randomUUID();
    await db.insert(approvals).values({
      id: approvalId, companyId, type: "verification_change", requestedByAgentId: requesterId,
      status: input.approvalStatus ?? "pending", createdAt: REQUESTED_AT, updatedAt: REQUESTED_AT,
      payload: {
        richiedente: { agentId: requesterId, nome: "Marketing" },
        approvatoreIndicato: input.boardApprover ? null : { agentId: approverId, nome: "Direzione Codex", vendor: ["openai"] },
      },
    });
    await db.insert(issueApprovals).values({ companyId, issueId, approvalId, linkedByAgentId: requesterId });
    return { companyId, requesterId, approverId, issueId, approvalId };
  }

  async function seedQueuedRun(companyId: string, agentId: string, issueId: string, createdAt = later(19)) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId, agentId, invocationSource: "automation", status: "queued",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "verification_change_requested" },
      createdAt, updatedAt: createdAt,
    });
    return id;
  }

  async function seedApproverWake(s: { companyId: string; approverId: string; issueId: string }, status: string, at: Date) {
    await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId: s.approverId, source: "automation", triggerDetail: "system",
      reason: "verification_change_requested", payload: { issueId: s.issueId }, status,
      requestedAt: at, createdAt: at, updatedAt: at,
    });
  }

  describe("dispatch admission", () => {
    it("does not cancel the queued wake of the named approver of a pending request", async () => {
      const s = await seedScenario();
      const runId = await seedQueuedRun(s.companyId, s.approverId, s.issueId);
      const outcome = await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({
        runId, companyId: s.companyId, expectedStatus: "queued", now: later(19),
      });
      expect(outcome).toMatchObject({ outcome: "not_stale" });
    });

    it("still cancels the approver once the request has been decided", async () => {
      const s = await seedScenario({ approvalStatus: "approved" });
      const runId = await seedQueuedRun(s.companyId, s.approverId, s.issueId);
      const outcome = await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({
        runId, companyId: s.companyId, expectedStatus: "queued", now: later(19),
      });
      expect(outcome).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    });

    it("still cancels an agent that is not the named approver", async () => {
      const s = await seedScenario();
      const intruderId = await seedAgent(s.companyId, "Intruder");
      const runId = await seedQueuedRun(s.companyId, intruderId, s.issueId);
      const outcome = await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({
        runId, companyId: s.companyId, expectedStatus: "queued", now: later(19),
      });
      expect(outcome).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    });
  });

  describe("bounded recovery", () => {
    function recorder() {
      const calls: Array<{ agentId: string; opts: Record<string, any> }> = [];
      const keys = new Set<string>();
      return {
        calls,
        enqueueWakeup: async (agentId: string, opts: Record<string, any> = {}) => {
          if (opts.idempotencyKey && keys.has(opts.idempotencyKey)) return null;
          if (opts.idempotencyKey) keys.add(opts.idempotencyKey);
          calls.push({ agentId, opts });
          return { id: randomUUID() };
        },
      };
    }

    it("wakes only the approver of the AGE-2580 shape, once per pass and idempotently", async () => {
      const s = await seedScenario();
      // The original wake reached a run that dispatch cancelled.
      await seedApproverWake(s, "cancelled", REQUESTED_AT);
      const r = recorder();
      const first = await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(60) });
      const second = await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(60) });
      expect(first).toEqual({ woken: 1, approvalIds: [s.approvalId] });
      expect(second.woken).toBe(0);
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.agentId).toBe(s.approverId);
      expect(r.calls[0]!.agentId).not.toBe(s.requesterId);
      expect(r.calls[0]!.opts).toMatchObject({
        reason: "verification_change_requested",
        idempotencyKey: `verification_change_approver:${s.approvalId}:2`,
        payload: { issueId: s.issueId, approvalId: s.approvalId },
        contextSnapshot: { issueId: s.issueId, approvalId: s.approvalId, wakeReason: "verification_change_requested" },
      });
    });

    it("leaves a live approver wake alone", async () => {
      const s = await seedScenario();
      await seedApproverWake(s, "deferred_issue_execution", REQUESTED_AT);
      const r = recorder();
      expect((await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(60) })).woken).toBe(0);
      expect(r.calls).toHaveLength(0);
    });

    it("leaves a live approver run alone", async () => {
      const s = await seedScenario();
      await seedApproverWake(s, "claimed", REQUESTED_AT);
      await seedQueuedRun(s.companyId, s.approverId, s.issueId);
      const r = recorder();
      expect((await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(60) })).woken).toBe(0);
    });

    it("stops after the bounded number of wakes", async () => {
      const s = await seedScenario();
      for (let i = 0; i < VERIFICATION_APPROVER_MAX_WAKES; i += 1) await seedApproverWake(s, "cancelled", later(i * 20));
      const r = recorder();
      expect((await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(600) })).woken).toBe(0);
    });

    // Writes to the real agent_wakeup_requests table, so only the database can
    // refuse a duplicate key. The barrier makes both passes read wakes=1 before
    // either one enqueues.
    function persistentQueue(parties: number) {
      let arrived = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      return {
        enqueueWakeup: async (agentId: string, opts: Record<string, any> = {}) => {
          arrived += 1;
          if (arrived >= parties) release();
          await barrier;
          const [agent] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
          const [row] = await db.insert(agentWakeupRequests).values({
            companyId: agent!.companyId,
            agentId, source: opts.source, triggerDetail: opts.triggerDetail, reason: opts.reason,
            payload: opts.payload, status: "queued", idempotencyKey: opts.idempotencyKey,
          }).returning({ id: agentWakeupRequests.id });
          return row ?? null;
        },
      };
    }

    it("claims each bounded attempt once even when two passes race", async () => {
      const s = await seedScenario();
      await seedApproverWake(s, "cancelled", REQUESTED_AT);
      const queue = persistentQueue(2);
      const [a, b] = await Promise.all([
        reconcileStrandedVerificationApprovers(db, { enqueueWakeup: queue.enqueueWakeup, now: later(60) }),
        reconcileStrandedVerificationApprovers(db, { enqueueWakeup: queue.enqueueWakeup, now: later(60) }),
      ]);
      expect(a.woken + b.woken).toBe(1);
      const attempts = await db.select({ key: agentWakeupRequests.idempotencyKey }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, s.companyId),
        like(agentWakeupRequests.idempotencyKey, "verification_change_approver:%"),
      ));
      expect(attempts.map((row) => row.key)).toEqual([`verification_change_approver:${s.approvalId}:2`]);
    });

    describe("deliberate waits of the requester stay untouched", () => {
      async function expectRequesterUntouched(s: { companyId: string; requesterId: string; issueId: string }, before: Record<string, unknown>) {
        const r = recorder();
        await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(60) });
        expect(r.calls.filter((call) => call.agentId === s.requesterId)).toHaveLength(0);
        expect(r.calls.every((call) => call.opts.payload.issueId === s.issueId && call.opts.payload.approvalId)).toBe(true);
        const requesterWakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.agentId, s.requesterId));
        expect(requesterWakes).toHaveLength(0);
        const [after] = await db.select({
          status: issues.status, assigneeAgentId: issues.assigneeAgentId, monitorNextCheckAt: issues.monitorNextCheckAt,
          monitorAttemptCount: issues.monitorAttemptCount,
        }).from(issues).where(eq(issues.id, s.issueId));
        expect(after).toEqual(before);
      }

      it("keeps a scheduled monitor", async () => {
        const s = await seedScenario();
        const nextCheck = later(240);
        await db.update(issues).set({ monitorNextCheckAt: nextCheck, monitorNotes: "test esterni" }).where(eq(issues.id, s.issueId));
        await expectRequesterUntouched(s, {
          status: "in_progress", assigneeAgentId: s.requesterId, monitorNextCheckAt: nextCheck, monitorAttemptCount: 0,
        });
      });

      it("keeps a blocker", async () => {
        const s = await seedScenario({ issueStatus: "blocked" });
        const blockerId = randomUUID();
        await db.insert(issues).values({ id: blockerId, companyId: s.companyId, title: "Blocker", status: "todo", priority: "high" });
        await db.insert(issueRelations).values({ companyId: s.companyId, issueId: blockerId, relatedIssueId: s.issueId, type: "blocks" });
        await expectRequesterUntouched(s, {
          status: "blocked", assigneeAgentId: s.requesterId, monitorNextCheckAt: null, monitorAttemptCount: 0,
        });
      });

      it("keeps a pending interaction", async () => {
        const s = await seedScenario();
        await db.insert(issueThreadInteractions).values({
          companyId: s.companyId, issueId: s.issueId, kind: "request_confirmation", status: "pending",
          createdByAgentId: s.requesterId, payload: { version: 1, prompt: "Confermi il testo?" },
        });
        await expectRequesterUntouched(s, {
          status: "in_progress", assigneeAgentId: s.requesterId, monitorNextCheckAt: null, monitorAttemptCount: 0,
        });
      });
    });

    it("ignores decided requests, closed tasks and board approvers", async () => {
      const r = recorder();
      await seedScenario({ approvalStatus: "rejected" });
      await seedScenario({ issueStatus: "done" });
      await seedScenario({ boardApprover: true });
      expect((await reconcileStrandedVerificationApprovers(db, { enqueueWakeup: r.enqueueWakeup, now: later(600) })).woken).toBe(0);
      expect(r.calls).toHaveLength(0);
    });
  });
});
