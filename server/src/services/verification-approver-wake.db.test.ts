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
  issues,
} from "@paperclipai/db";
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
