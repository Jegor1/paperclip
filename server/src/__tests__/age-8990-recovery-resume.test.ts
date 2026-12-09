import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { LEGACY_RECOVERY_CAUSE } from "../services/legacy-execution-recovery.js";

// AGE-8990: these cases must run against a real PostgreSQL. Point
// PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL at a dedicated *_test database.
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("AGE-8990 automatic resume after legacy interruptions and provider quota", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-age-8990-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 30_000);

  // Dedicated *_test database: wipe every company-scoped row (runs, wakes,
  // events, recovery actions...) so the global recovery sweep only sees this case.
  async function wipe() {
    await db.execute(sql`TRUNCATE TABLE "companies", "user" CASCADE`);
  }
  beforeEach(wipe);
  afterEach(wipe);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seed(status: "todo" | "in_progress" = "in_progress") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const prefix = `RS${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Resume Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false,
    });
    const responsibleUserId = randomUUID();
    await db.insert(authUsers).values({
      id: responsibleUserId, name: "Recovery operator", email: `${responsibleUserId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.update(companies).set({ defaultResponsibleUserId: responsibleUserId }).where(eq(companies.id, companyId));
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {},
    });
    // Occupy the agent's only dispatch slot with unrelated work: these cases
    // exercise real wake admission but must not launch a provider process.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId, agentId, invocationSource: "manual", status: "running",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Resume me", status, priority: "high",
      assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1`,
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });
    return { companyId, agentId, issueId };
  }

  async function seedInterruptedLegacyRun(f: Awaited<ReturnType<typeof seed>>, errorCode = "orphaned_running_run") {
    const runId = randomUUID();
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: f.companyId, agentId: f.agentId,
      invocationSource: "automation", runtimeMode: "legacy",
      status: "interrupted", errorCode,
      startedAt, finishedAt: new Date(startedAt.getTime() + 60_000),
      createdAt: startedAt,
      contextSnapshot: { issueId: f.issueId },
      resultJson: null,
    });
    return runId;
  }

  async function seedCancelledHold(f: Awaited<ReturnType<typeof seed>>, runId: string) {
    // Production shape (AGE-6734): the legacy hold was folded as an obsolete
    // conversation hold, resolved/cancelled, owned by the board, no wake.
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      status: "resolved", outcome: "cancelled", ownerType: "board", returnOwnerAgentId: f.agentId,
      cause: LEGACY_RECOVERY_CAUSE, fingerprint: `legacy-execution:${runId}`,
      evidence: { runId, attempt: 1, adapterRecovery: "unsupported_or_unknown", originalFailureCode: "orphaned_running_run" },
      nextAction: "Automatic attempts stopped. Send a new message to continue the conversation.",
      resolutionNote: "Conversation continuation does not replay prior tool calls.",
      resolvedAt: new Date(), attemptCount: 1,
    }).returning();
    return hold!;
  }

  async function issueRuns(issueId: string) {
    const rows = await db.select().from(heartbeatRuns);
    return rows.filter((row) => (row.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId);
  }

  describe("legacy interrupted run (verifica 1)", () => {
    it("hands a historical cancelled hold to the assignee with one reconciliation wake and no replay", async () => {
      const f = await seed();
      const runId = await seedInterruptedLegacyRun(f);
      const hold = await seedCancelledHold(f, runId);
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(first.skippedByReason.legacy_execution_hold ?? 0).toBe(0);
      expect(first.issueIds).toContain(f.issueId);

      const wakes = await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, `legacy-assignee-reconciliation:${runId}`));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ agentId: f.agentId, reason: "issue_execution_reconciliation_needed" });
      expect(wakes[0]!.runId).toBeTruthy();

      const successors = (await issueRuns(f.issueId)).filter((run) => run.id !== runId);
      expect(successors).toHaveLength(1);
      // A fresh reconciliation turn, never a retry/replay of the interrupted run.
      expect(successors[0]!.retryOfRunId).toBeNull();
      expect(successors[0]!.contextSnapshot).toMatchObject({
        issueId: f.issueId,
        wakeReason: "issue_execution_reconciliation_needed",
        legacyExecutionReconciliation: { sourceRunId: runId, originalFailureCode: "orphaned_running_run" },
      });
      expect((successors[0]!.contextSnapshot as Record<string, unknown>).retryOfRunId).toBeUndefined();

      const [handed] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, hold.id));
      expect(handed).toMatchObject({
        status: "resolved", outcome: "handed_back", ownerType: "agent", ownerAgentId: f.agentId,
      });
      expect(handed!.evidence).toMatchObject({
        assigneeReconciliation: { runId, agentId: f.agentId, state: "admitted", wakeRunId: successors[0]!.id },
      });
      const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(original).toMatchObject({ status: "interrupted", errorCode: "orphaned_running_run" });

      // Settle the successor without a newer run: the next pass must not wake again for the same run.
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, successors[0]!.id));
      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, `legacy-assignee-reconciliation:${runId}`))).toHaveLength(1);
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId)).toHaveLength(0);
    });

    it("creates and hands over the hold in the same pass when no hold exists yet", async () => {
      const f = await seed();
      const runId = await seedInterruptedLegacyRun(f, "server_shutdown_interrupted");
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });

      const holds = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.sourceIssueId, f.issueId), eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`),
      ));
      expect(holds).toHaveLength(1);
      expect(holds[0]).toMatchObject({ status: "resolved", outcome: "handed_back", ownerType: "agent", ownerAgentId: f.agentId });
      const successors = (await issueRuns(f.issueId)).filter((run) => run.id !== runId);
      expect(successors).toHaveLength(1);
      expect(successors[0]!.retryOfRunId).toBeNull();
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue!.status).toBe("in_progress");
      expect(issue!.assigneeAgentId).toBe(f.agentId);
    });

    it("keeps a failed legacy run with an uncertain outcome with the board", async () => {
      const f = await seed();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        runtimeMode: "legacy", status: "failed", errorCode: "adapter_failed",
        startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId, executionRetryAccounting: { failureRetries: 2, maxTurnContinuations: 0 } },
      });
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId)).toHaveLength(0);
      expect(await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, `legacy-assignee-reconciliation:${runId}`))).toHaveLength(0);
    });
  });

  describe("provider quota after three attempts (verifica 2)", () => {
    async function seedQuotaRun(f: Awaited<ReturnType<typeof seed>>, withActiveHold: boolean) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        runtimeMode: "legacy", status: "failed", errorCode: "provider_quota",
        error: "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 12th, 2026 12:19 AM.",
        startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId, executionRetryAccounting: { failureRetries: 2, maxTurnContinuations: 0 } },
        resultJson: { errorFamily: "provider_quota", stopReason: "adapter_failed" },
      });
      if (withActiveHold) {
        await db.insert(issueRecoveryActions).values({
          companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
          status: "active", ownerType: "board", returnOwnerAgentId: f.agentId,
          cause: LEGACY_RECOVERY_CAUSE, fingerprint: `legacy-execution:${runId}`,
          evidence: { runId, attempt: 3, adapterRecovery: "unsupported_or_unknown", originalFailureCode: "provider_quota" },
          nextAction: "Inspect the stopped provider and recorded actions.", attemptCount: 1,
        });
      }
      return runId;
    }

    it("monitors an in_progress task with backoff and restarts it when the quota returns", async () => {
      const f = await seed("in_progress");
      const runId = await seedQuotaRun(f, true);
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      const before = Date.now();

      const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(first.providerQuotaMonitored).toBe(1);
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue!.monitorNextCheckAt).toBeTruthy();
      expect(issue!.monitorNextCheckAt!.getTime()).toBeGreaterThan(before + 30 * 60 * 1000);
      expect(issue!.executionPolicy).toMatchObject({ monitor: { externalRef: runId } });
      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(hold).toMatchObject({ status: "resolved", outcome: "handed_back" });

      // A second pass while waiting does not stack attempts.
      const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(second.skippedByReason.provider_quota_monitor_active).toBe(1);
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId)).toHaveLength(0);

      // The quota returns: the due monitor wakes the assignee.
      const tick = await heartbeat.tickIssueMonitors(new Date(issue!.monitorNextCheckAt!.getTime() + 1_000));
      expect(tick).toMatchObject({ triggered: 1, skipped: 0 });
      const successors = (await issueRuns(f.issueId)).filter((run) => run.id !== runId);
      expect(successors).toHaveLength(1);
      expect(successors[0]!.agentId).toBe(f.agentId);
    });

    it("schedules a backoff retry for a todo task and promotes it when due", async () => {
      const f = await seed("todo");
      const runId = await seedQuotaRun(f, false);
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });
      const before = Date.now();

      const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(first.providerQuotaMonitored).toBe(1);
      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      const scheduled = (await issueRuns(f.issueId)).filter((run) => run.status === "scheduled_retry");
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]).toMatchObject({ agentId: f.agentId, scheduledRetryReason: "provider_quota_recovery" });
      expect(scheduled[0]!.scheduledRetryAt!.getTime()).toBeGreaterThan(before + 30 * 60 * 1000);

      const promoted = await heartbeat.promoteDueScheduledRetries(new Date(scheduled[0]!.scheduledRetryAt!.getTime() + 1_000));
      expect(promoted).toMatchObject({ promoted: 1 });
      const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scheduled[0]!.id));
      expect(after!.status).not.toBe("scheduled_retry");
    });
  });
});
