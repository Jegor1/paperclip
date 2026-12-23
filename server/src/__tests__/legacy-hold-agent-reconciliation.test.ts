import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  costEvents,
  environmentLeases,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

import { heartbeatService } from "../services/heartbeat.ts";
import { reconcileLegacyHoldWithAgent } from "../services/legacy-hold-agent-reconciliation.js";
import { deliverReconciledExecutions, validateExecutionReconciliation } from "../services/execution-recovery-resolution.js";
import { MAX_AUTOMATIC_LEGACY_RECONCILIATIONS } from "../services/legacy-hold-agent-reconciliation.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_STALE_LOCK_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) console.warn(`Skipping: ${embeddedPostgresSupport.reason ?? "unsupported"}`);

describeEmbeddedPostgres("AGE-8770 legacy hold reconciled by the assigned agent", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-legacy-hold-agent-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 180_000);

  /** The delivered wake starts a real queued run; wait until it has finished failing (no adapter here). */
  async function settleRuns() {
    await new Promise(resolve => setTimeout(resolve, 1000));
    for (let i = 0; i < 100; i += 1) {
      const live = (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns))
        .filter(run => run.status === "queued" || run.status === "running");
      if (!live.length) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  afterEach(async () => {
    await settleRuns();
    await new Promise(resolve => setTimeout(resolve, 500));
    await db.execute(sql`truncate table companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  /** Production shape (8/12): interrupted/orphaned_running_run, legacy, no locks, no successor. */
  async function seedProductionShape(agentStatus = "active", adapterType = "codex_local") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const oldRunId = randomUUID();
    const finished = new Date(Date.now() - 4 * 24 * 3_600_000);
    await db.insert(companies).values({
      id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", status: agentStatus,
      adapterType, adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Stuck after restart", status: "in_progress", priority: "high",
      assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null,
      createdAt: new Date(Date.now() - 10 * 24 * 3_600_000),
    });
    await db.insert(heartbeatRuns).values({
      id: oldRunId, companyId, agentId, invocationSource: "on_demand", status: "interrupted",
      runtimeMode: "legacy", error: "Process lost -- server may have restarted", errorCode: "orphaned_running_run",
      startedAt: new Date(finished.getTime() - 60_000), finishedAt: finished,
      contextSnapshot: { issueId }, issueId, scopeKind: "issue", responsibleUserId: "local-board",
    });
    return { companyId, agentId, issueId, oldRunId };
  }

  async function successorsOf(runId: string) {
    return (await db.select().from(heartbeatRuns))
      .filter(run => (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId === runId);
  }
  async function holds(issueId: string) {
    return db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
  }

  it("first pass hands the run to its agent with a reconciliation context, the second pass does nothing", async () => {
    const { agentId, issueId, oldRunId } = await seedProductionShape();
    const heartbeat = heartbeatService(db);

    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await settleRuns();
    const afterFirst = await successorsOf(oldRunId);
    const diag = JSON.stringify({ first, holds: (await holds(issueId)).map(h => ({ status: h.status, outcome: h.outcome, ownerType: h.ownerType })),
      runs: afterFirst.map(run => ({ status: run.status, agent: run.agentId === agentId })) });
    expect(afterFirst, diag).toHaveLength(1);
    expect(afterFirst[0]!.agentId).toBe(agentId);
    expect(afterFirst[0]!.retryOfRunId).toBe(oldRunId);
    const ctx = afterFirst[0]!.contextSnapshot as Record<string, unknown>;
    expect(ctx.source).toBe("execution.reconciled");
    expect(ctx.forceFreshSession).toBe(true);
    expect(first.continuationRequeued, diag).toBe(1);
    expect(first.issueIds, diag).toEqual([issueId]);

    const [hold] = await holds(issueId);
    expect(hold!.status).toBe("resolved");
    expect(hold!.outcome).toBe("restored");
    expect(hold!.nextAction).toContain(oldRunId);
    expect(hold!.nextAction).toContain("verify what is already done");
    expect((hold!.evidence.automaticReconciliation as { attempt: number }).attempt).toBe(1);
    expect(ctx.recoveryActionId).toBe(hold!.id);
    const activity = await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.execution_reconciliation_delegated")));
    expect(activity).toHaveLength(1);

    const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    expect(await successorsOf(oldRunId), JSON.stringify({ second })).toHaveLength(1);
    expect(await holds(issueId)).toHaveLength(1);
    const wakes = (await db.select().from(agentWakeupRequests))
      .filter(w => w.idempotencyKey?.startsWith("execution-reconciliation:"));
    expect(wakes, JSON.stringify({ second })).toHaveLength(1);
  });

  it("stops after the reconciliation budget and escalates as before", { timeout: 90_000 }, async () => {
    const { agentId, issueId, oldRunId } = await seedProductionShape();
    const heartbeat = heartbeatService(db);
    let source: string = oldRunId;
    const results: unknown[] = [];
    for (let attempt = 1; attempt <= MAX_AUTOMATIC_LEGACY_RECONCILIATIONS; attempt += 1) {
      results.push(await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true }));
      await deliverReconciledExecutions(db, heartbeat.wakeup);
      await settleRuns();
      const [next] = await successorsOf(source);
      let why = "n/a";
      if (!next) {
        const last = (await db.select().from(heartbeatRuns)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
        try { await validateExecutionReconciliation({ db, companyId: last.companyId, issueId, agentId, sourceRunId: last.id,
          decision: { runId: last.id, providerStopped: true, actionOutcome: "mixed", outcomeEvidence: "x".repeat(30) } }); why = "valid"; }
        catch (e) { why = String((e as Error).message).slice(0, 300); }
      }
      const dump = JSON.stringify({ why, attempt, results: results.slice(-1),
        runs: (await db.select().from(heartbeatRuns)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map(r => ({ id: r.id.slice(0, 8), status: r.status, code: r.errorCode, retryOf: r.retryOfRunId?.slice(0, 8), prev: String((r.contextSnapshot as Record<string, unknown>)?.previousRunId ?? "").slice(0, 8), mode: r.runtimeMode })),
        holds: (await holds(issueId)).map(h => ({ run: String(h.evidence.runId).slice(0, 8), status: h.status, auto: Boolean(h.evidence.automaticReconciliation) })),
        issue: (await db.select({ s: issues.status, e: issues.executionRunId, c: issues.checkoutRunId }).from(issues).where(eq(issues.id, issueId))),
        wakes: (await db.select({ s: agentWakeupRequests.status, k: agentWakeupRequests.idempotencyKey, r: agentWakeupRequests.reason }).from(agentWakeupRequests)) });
      expect(next, dump).toBeTruthy();
      // The successor is lost to another restart: same production shape again
      // (an orphaned run has already had its execution environment released).
      await db.update(environmentLeases).set({ releasedAt: new Date() }).where(eq(environmentLeases.heartbeatRunId, next!.id));
      await db.update(heartbeatRuns).set({
        status: "interrupted", errorCode: "orphaned_running_run", error: "Process lost -- server may have restarted",
        finishedAt: new Date(Date.now() - 3_600_000), runtimeMode: "legacy", resultJson: null, processPid: null,
      }).where(eq(heartbeatRuns.id, next!.id));
      await db.update(agentWakeupRequests).set({ status: "failed" }).where(eq(agentWakeupRequests.agentId, agentId));
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null, executionLockedAt: null, status: "in_progress" })
        .where(eq(issues.id, issueId));
      source = next!.id;
    }
    await settleRuns();
    const beyond = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const diag = JSON.stringify({ beyond, holds: (await holds(issueId)).map(h => ({ status: h.status, owner: h.ownerType, auto: Boolean(h.evidence.automaticReconciliation) })) });
    expect(await successorsOf(source), diag).toHaveLength(0);
    expect(beyond.escalated, diag).toBe(1);
    const all = await holds(issueId);
    expect(all, diag).toHaveLength(MAX_AUTOMATIC_LEGACY_RECONCILIATIONS + 1);
    const latest = all.find(h => h.evidence.runId === source)!;
    expect(latest.status, diag).toBe("active");
    expect(latest.ownerType).toBe("board");
    expect(latest.evidence.executionReconciliation).toBeUndefined();
  });

  it("keeps the hold and wakes nobody when the assignee is not invokable", async () => {
    const { issueId, oldRunId } = await seedProductionShape("paused");
    const heartbeat = heartbeatService(db);
    const result = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const diag = JSON.stringify({ result, holds: (await holds(issueId)).map(h => ({ status: h.status, auto: Boolean(h.evidence.automaticReconciliation) })) });
    expect(await successorsOf(oldRunId), diag).toHaveLength(0);
    expect((await holds(issueId)).filter(h => h.evidence.automaticReconciliation), diag).toHaveLength(0);
    expect((await db.select().from(agentWakeupRequests)).filter(w => w.idempotencyKey?.startsWith("execution-reconciliation:")), diag).toHaveLength(0);
    expect(result.continuationRequeued, diag).toBe(0);
  });

  async function noReconciliation(issueId: string, diag: unknown) {
    const actions = await holds(issueId);
    expect(actions.filter(h => h.evidence.executionReconciliation || h.evidence.automaticReconciliation), JSON.stringify(diag)).toHaveLength(0);
  }

  it.each([
    ["the task is blocked", { status: "blocked" }],
    ["the checkout lock is still held", { checkoutRunId: "RUN" }],
  ])("negative (race guard): not reconciled when %s, and no hold is left behind", async (_name, patch) => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    const live = randomUUID();
    await db.insert(heartbeatRuns).values({ id: live, companyId, agentId, invocationSource: "on_demand", status: "failed", contextSnapshot: { issueId: randomUUID() } });
    await db.update(issues).set(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === "RUN" ? live : v]))).where(eq(issues.id, issueId));
    const outcome = await reconcileLegacyHoldWithAgent(db, { companyId, issueId, agentId, sourceRunId: oldRunId });
    expect(outcome).toBe("not_applicable");
    expect(await holds(issueId)).toHaveLength(0);
  });

  it("negative (race guard): not reconciled when a newer run exists for the issue", async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId, invocationSource: "on_demand", status: "succeeded",
      contextSnapshot: { issueId }, issueId, scopeKind: "issue", createdAt: new Date(Date.now() + 1000) });
    expect(await reconcileLegacyHoldWithAgent(db, { companyId, issueId, agentId, sourceRunId: oldRunId })).toBe("not_applicable");
    expect(await holds(issueId)).toHaveLength(0);
  });

  it("negative (perimeter): a system-cancelled run keeps the board hold and escalation", async () => {
    const { issueId, oldRunId } = await seedProductionShape();
    await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", error: "Cancelled because the workspace lease expired" })
      .where(eq(heartbeatRuns.id, oldRunId));
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const diag = { result, holds: await holds(issueId) };
    expect(result.escalated, JSON.stringify(diag)).toBe(1);
    expect(result.continuationRequeued).toBe(0);
    await noReconciliation(issueId, diag);
    expect((await holds(issueId))[0]).toMatchObject({ status: "active", ownerType: "board" });
  });

  it("negative (board action): another active board action on the issue blocks the takeover", async () => {
    const { companyId, issueId, oldRunId } = await seedProductionShape();
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "active", ownerType: "board",
      cause: "some_other_board_decision", fingerprint: "other-board-action", evidence: {}, nextAction: "Board decides.",
    });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await noReconciliation(issueId, result);
    expect(result.continuationRequeued, JSON.stringify(result)).toBe(0);
    expect(await successorsOf(oldRunId)).toHaveLength(0);
  });

  it("negative (remote sandbox): a non-local lease without a termination receipt is not reconciled", async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    await db.insert(environmentLeases).values({
      companyId, heartbeatRunId: oldRunId, issueId, status: "released", provider: "sandbox", providerLeaseId: "sb-1",
      releasedAt: new Date(), cleanupStatus: "success", metadata: {},
    });
    expect(await reconcileLegacyHoldWithAgent(db, { companyId, issueId, agentId, sourceRunId: oldRunId })).toBe("not_applicable");
    expect(await holds(issueId)).toHaveLength(0);
  });

  it.each(["codex_local", "claude_local", "opencode_local"])("production adapters: %s is reconciled once, the second pass does nothing", { timeout: 90_000 }, async (adapterType) => {
    const { issueId, oldRunId } = await seedProductionShape("active", adapterType);
    const heartbeat = heartbeatService(db);
    // The adapter binary is absent here, so the delivered run fails at once and
    // ordinary retry scheduling may add runs: count the reconciliation wake and hold instead.
    const reconciliationWakes = async () => (await db.select().from(agentWakeupRequests))
      .filter(w => w.idempotencyKey?.startsWith("execution-reconciliation:"));
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await settleRuns();
    const diag = JSON.stringify({ adapterType, first });
    expect(first.continuationRequeued, diag).toBe(1);
    expect(await reconciliationWakes(), diag).toHaveLength(1);
    expect((await successorsOf(oldRunId)).filter(run => run.retryOfRunId === oldRunId), diag).toHaveLength(1);
    const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await settleRuns();
    const diag2 = JSON.stringify({ adapterType, second });
    expect(second.continuationRequeued, diag2).toBe(0);
    expect(await reconciliationWakes(), diag2).toHaveLength(1);
    expect((await holds(issueId)).filter(h => h.evidence.runId === oldRunId), diag2).toHaveLength(1);
  });

  it("negative (provider quota): left to the quota branch, no reconciliation and no hold", async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    await db.update(heartbeatRuns).set({ errorCode: "provider_quota", error: "usage limit reached" }).where(eq(heartbeatRuns.id, oldRunId));
    expect(await reconcileLegacyHoldWithAgent(db, { companyId, issueId, agentId, sourceRunId: oldRunId })).toBe("not_applicable");
    expect(await holds(issueId)).toHaveLength(0);
  });

  it("negative (AGE-8750 skip): a succeeded run with a legacy hold stays skipped, exactly as on develop", async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    await db.update(heartbeatRuns).set({ status: "succeeded", errorCode: null, error: null }).where(eq(heartbeatRuns.id, oldRunId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "active", ownerType: "board",
      returnOwnerAgentId: agentId, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${oldRunId}`, evidence: { runId: oldRunId, workspaceRestoreFailure: "restore_unsafe_archive" },
      nextAction: "Workspace repair required.",
    });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const diag = JSON.stringify(result);
    expect(result.continuationRequeued, diag).toBe(0);
    expect(result.skipped, diag).toBeGreaterThanOrEqual(1);
    await noReconciliation(issueId, result);
    expect(await holds(issueId)).toHaveLength(1);
  });

  it("negative (older blocking hold): takeover rolls back and creates nothing when another no-replay hold still blocks the issue", async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    const earlier = randomUUID();
    await db.insert(heartbeatRuns).values({ id: earlier, companyId, agentId, invocationSource: "on_demand", status: "failed",
      contextSnapshot: { issueId }, issueId, scopeKind: "issue", createdAt: new Date(Date.now() - 20 * 24 * 3_600_000) });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked", ownerType: "board",
      returnOwnerAgentId: agentId, cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${earlier}`,
      evidence: { runId: earlier, automaticRecovery: { policy: "preserve_without_replay_v1", runId: earlier, replay: "blocked", actionOutcome: "unknown" } },
      nextAction: "Held.", resolvedAt: new Date(),
    });
    expect(await reconcileLegacyHoldWithAgent(db, { companyId, issueId, agentId, sourceRunId: oldRunId })).toBe("not_applicable");
    const all = await holds(issueId);
    expect(all).toHaveLength(1);
    expect(all[0]!.evidence.runId).toBe(earlier);
    expect(all[0]!.outcome).toBe("blocked");
  });

  it("production shape: a settled no-replay hold, released local lease and dead pid is reconciled in the same pass, wake delivered once", { timeout: 90_000 }, async () => {
    const { companyId, agentId, issueId, oldRunId } = await seedProductionShape();
    await db.update(heartbeatRuns).set({ processPid: 2_000_000_000, processGroupId: 2_000_000_000 }).where(eq(heartbeatRuns.id, oldRunId));
    await db.insert(environmentLeases).values({
      companyId, heartbeatRunId: oldRunId, issueId, status: "released", provider: "local", releasedAt: new Date(), cleanupStatus: "success", metadata: {},
    });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "resolved", outcome: "blocked", ownerType: "board",
      returnOwnerAgentId: agentId, cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${oldRunId}`,
      evidence: { runId: oldRunId, originalFailureCode: "orphaned_running_run",
        automaticRecovery: { policy: "preserve_without_replay_v1", runId: oldRunId, replay: "blocked", actionOutcome: "unknown" } },
      nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
      resolvedAt: new Date(),
    });
    const heartbeat = heartbeatService(db);
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await settleRuns();
    const wakes = async () => (await db.select().from(agentWakeupRequests)).filter(w => w.idempotencyKey?.startsWith("execution-reconciliation:"));
    const diag = JSON.stringify({ first, holds: (await holds(issueId)).map(h => ({ status: h.status, outcome: h.outcome })) });
    expect(first.continuationRequeued, diag).toBe(1);
    expect(await wakes(), diag).toHaveLength(1);
    const [hold] = await holds(issueId);
    expect(hold!.evidence.continuationDelivery, diag).toBe("delivered");
    const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await settleRuns();
    expect(await wakes(), JSON.stringify({ second })).toHaveLength(1);
    expect(await holds(issueId)).toHaveLength(1);
  });
});
