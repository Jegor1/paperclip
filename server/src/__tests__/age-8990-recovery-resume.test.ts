import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { recoveryService } from "../services/recovery/service.js";
import { LEGACY_RECOVERY_CAUSE } from "../services/legacy-execution-recovery.js";

// AGE-8990: these cases must run against a real PostgreSQL. Point
// PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL at a dedicated *_test database.
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("AGE-8990 provider quota resume past a legacy board hold", () => {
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


  async function issueRuns(issueId: string) {
    const rows = await db.select().from(heartbeatRuns);
    return rows.filter((row) => (row.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId);
  }

  describe("provider quota after three attempts: legacy hold released to the quota lane", () => {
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
      // First quota failure: develop's (#77) backoff is 5 min, the stated date is not a clock reset.
      expect(issue!.monitorNextCheckAt!.getTime()).toBeGreaterThan(before + 4 * 60 * 1000);
      expect(issue!.executionPolicy).toMatchObject({ monitor: { externalRef: runId } });
      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(hold).toMatchObject({ status: "resolved", outcome: "handed_back" });

      // A second pass while waiting does not stack attempts.
      const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      expect(second.skippedByReason.provider_quota_monitor_active).toBe(1);
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId)).toHaveLength(0);

      // The due monitor never replays a spent transient budget itself
      // (develop #77 / AGE-8770): it only re-checks, the stranded sweep resumes.
      const tick = await heartbeat.tickIssueMonitors(new Date(issue!.monitorNextCheckAt!.getTime() + 1_000));
      expect(tick).toMatchObject({ triggered: 1, skipped: 0 });
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId)).toHaveLength(0);

      // The quota returns (the agent ran successfully again): the sweep resumes
      // the task exactly once, and the released hold is not filed again.
      await db.insert(heartbeatRuns).values({
        id: randomUUID(), companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        runtimeMode: "legacy", status: "succeeded", startedAt: new Date(), finishedAt: new Date(Date.now() + 1_000),
        contextSnapshot: {},
      });
      const resumed = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      const again = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      const pendingRuns = (await issueRuns(f.issueId))
        .filter((run) => run.id !== runId && !["failed", "succeeded", "cancelled"].includes(run.status));
      const pendingWakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.agentId)))
        .filter((wake) => (wake.payload as Record<string, unknown> | null)?.issueId === f.issueId
          && !["cancelled", "failed", "skipped"].includes(wake.status)
          && !pendingRuns.some((run) => run.wakeupRequestId === wake.id));
      const holds = await db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.sourceIssueId, f.issueId), eq(issueRecoveryActions.status, "active")));
      const diagnostics = JSON.stringify({ tick, resumed, again, pendingRuns: pendingRuns.map((r) => r.status),
        pendingWakes: pendingWakes.map((w) => [w.reason, w.status]), holds: holds.map((h) => [h.kind, h.ownerType]) });
      expect(pendingRuns.length + pendingWakes.length, diagnostics).toBe(1);
      expect(holds, diagnostics).toHaveLength(0);
    });

    it("keeps a board reconciliation decision when a quota run is swept", async () => {
      const f = await seed("in_progress");
      const runId = await seedQuotaRun(f, true);
      await db.update(issueRecoveryActions).set({
        status: "resolved", outcome: "restored", resolvedAt: new Date(),
        resolutionNote: "Board decided: do not replay.",
        evidence: { runId, attempt: 3, originalFailureCode: "provider_quota",
          automaticRecovery: { replay: "blocked" }, executionReconciliation: { decision: "blocked" } },
      }).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });

      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(hold).toMatchObject({ outcome: "restored", resolutionNote: "Board decided: do not replay." });
      expect(hold!.evidence).not.toHaveProperty("providerQuotaRelease");
    });

    it("does not release the hold of an adapter_failed run that only mentions a rate limit", async () => {
      const f = await seed("in_progress");
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        runtimeMode: "legacy", status: "failed", errorCode: "adapter_failed",
        error: "Tool call failed: upstream rate limit, try again after 5 minutes",
        startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId, executionRetryAccounting: { failureRetries: 2, maxTurnContinuations: 0 } },
      });
      await db.insert(issueRecoveryActions).values({
        companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
        status: "active", ownerType: "board", returnOwnerAgentId: f.agentId,
        cause: LEGACY_RECOVERY_CAUSE, fingerprint: `legacy-execution:${runId}`,
        evidence: { runId, attempt: 3, adapterRecovery: "unsupported_or_unknown", originalFailureCode: "adapter_failed" },
        nextAction: "Inspect the stopped provider and recorded actions.", attemptCount: 1,
      });
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });

      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(hold).toMatchObject({ status: "active", ownerType: "board" });
      expect((await issueRuns(f.issueId)).filter((run) => run.id !== runId && run.retryOfRunId === runId)).toHaveLength(0);
    });

    it("files a board hold and never replays an adapter_failed run whose text reads like a quota refusal", async () => {
      const f = await seed("in_progress");
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        runtimeMode: "legacy", status: "failed", errorCode: "adapter_failed",
        error: "You've hit your usage limit. Try again later.",
        startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
        contextSnapshot: { issueId: f.issueId, executionRetryAccounting: { failureRetries: 2, maxTurnContinuations: 0 } },
      });
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
      await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });

      const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(holds).toHaveLength(1);
      expect(holds[0]).toMatchObject({ status: "active", ownerType: "board" });
      expect((await issueRuns(f.issueId)).filter((run) => run.retryOfRunId === runId)).toHaveLength(0);
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run!.errorCode).toBe("adapter_failed");
    });

    it("releases the legacy hold of a todo task so the quota lane owns it", async () => {
      const f = await seed("todo");
      const runId = await seedQuotaRun(f, true);
      const heartbeat = heartbeatService(db, { runtimeEnv: {} });

      const pass = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });

      const [hold] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.fingerprint, `legacy-execution:${runId}`));
      expect(hold).toMatchObject({ status: "resolved", outcome: "handed_back", ownerType: "system" });
      expect(hold!.evidence).toMatchObject({ providerQuotaRelease: { runId, previousOwnerType: "board" } });
      expect(pass.skippedByReason.legacy_hold_not_reconcilable ?? 0).toBe(0);
      expect(pass.escalated).toBe(0);
      expect((await issueRuns(f.issueId)).filter((run) => run.retryOfRunId === runId)).toHaveLength(0);
    });
  });
});
