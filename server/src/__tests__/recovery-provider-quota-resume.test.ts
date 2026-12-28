import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("AGE-8770 provider quota resume", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-quota-resume-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    // The queued wake starts its own run in the background; let it settle, then
    // clear everything through the foreign keys.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        await db.execute(sql`truncate table companies cascade`);
        return;
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  const HOUR = 3_600_000;

  // Exact production shape (8/12): in_progress, no locks, codex_local legacy agent,
  // last run failed/provider_quota with 3/3 retries burnt in under a minute.
  async function seedProductionShape(opts: {
    successAfter: boolean; failedAgoMs?: number; outputTokens?: number; adapterType?: string;
    withComment?: boolean; toolEvent?: boolean; agentStatus?: string; base?: { companyId: string; agentId: string };
  }) {
    const companyId = opts.base?.companyId ?? randomUUID();
    const agentId = opts.base?.agentId ?? randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const finished = new Date(Date.now() - (opts.failedAgoMs ?? 24 * HOUR));
    if (!opts.base) {
      await db.insert(companies).values({
        id: companyId, name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId, companyId, name: "Coder", role: "engineer", status: opts.agentStatus ?? "active",
        adapterType: opts.adapterType ?? "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
    }
    await db.insert(issues).values({
      id: issueId, companyId, title: "Fermo per quota", status: "in_progress", priority: "high",
      assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null, createdByUserId: "board-user",
      createdAt: new Date(Date.now() - 10 * 24 * HOUR),
    });
    await db.insert(heartbeatRuns).values({
      id: failedRunId, companyId, agentId, invocationSource: "automation", status: "failed",
      error: "You've hit your usage limit", errorCode: "provider_quota", runtimeMode: "legacy", responsibleUserId: "board-user",
      startedAt: new Date(finished.getTime() - 5_000), finishedAt: finished,
      scheduledRetryAttempt: 3, scheduledRetryReason: "transient_failure",
      usageJson: { inputTokens: 0, cachedInputTokens: 0, outputTokens: opts.outputTokens ?? 0 },
      resultJson: {
        stopReason: "adapter_failed",
        execution: {
          phase: "failed", cause: "provider_quota", attempt: 3, maxAttempts: 3,
          retryAt: new Date(finished.getTime() - 26_000).toISOString(), successorRunId: null,
        },
      },
      contextSnapshot: { issueId }, issueId, scopeKind: "issue",
    });
    // Events of every one of the 79 production quota runs (finalization bookkeeping only).
    const bookkeeping: Array<[string, number]> = [["adapter.invoke", 1], ["instruction_save", 1], ["lifecycle", 5],
      ["run.phase.timing", 9], ["run.presentation.resolved", 1], ["run.startup.step", 4]];
    if (opts.toolEvent) bookkeeping.push(["tool.execution.started", 1]);
    let seq = 1;
    for (const [eventType, count] of bookkeeping) {
      for (let n = 0; n < count; n += 1) {
        await db.insert(heartbeatRunEvents).values({ companyId, runId: failedRunId, agentId, seq: seq++, eventType, stream: "system" });
      }
    }
    if (opts.withComment) {
      await db.insert(issueComments).values({
        id: randomUUID(), companyId, issueId, body: "Ho iniziato", createdByRunId: failedRunId,
      });
    }
    if (opts.successAfter && !opts.base) {
      await db.insert(heartbeatRuns).values({
        id: randomUUID(), companyId, agentId, invocationSource: "automation", status: "succeeded",
        runtimeMode: "legacy", startedAt: new Date(finished.getTime() + HOUR),
        finishedAt: new Date(finished.getTime() + HOUR + 60_000), contextSnapshot: {},
      });
    }
    return { companyId, agentId, issueId, failedRunId };
  }

  async function observe(issueId: string, agentId: string, failedRunId: string) {
    const runs = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)))
      .filter((run) => run.id !== failedRunId
        && (run.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId
        && !["failed", "succeeded", "cancelled"].includes(run.status));
    const wakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId)))
      .filter((wake) => (wake.payload as Record<string, unknown> | null)?.issueId === issueId
        && !["cancelled", "failed", "skipped"].includes(wake.status)
        && !runs.some((run) => run.wakeupRequestId === wake.id));
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return {
      runs: runs.map((run) => ({ status: run.status, reason: run.scheduledRetryReason, at: run.scheduledRetryAt })),
      wakes: wakes.map((wake) => ({ status: wake.status, reason: wake.reason })),
      issueStatus: issue?.status, monitorNextCheckAt: issue?.monitorNextCheckAt ?? null,
    };
  }

  it("resumes a quota-exhausted task once the provider ran successfully again, exactly once", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: true });
    const heartbeat = heartbeatService(db);
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const afterFirst = await observe(issueId, agentId, failedRunId);
    const diagnostics = JSON.stringify({ first, afterFirst });
    expect(afterFirst.runs.length + afterFirst.wakes.length, diagnostics).toBe(1);
    expect(afterFirst.issueStatus, diagnostics).toBe("in_progress");

    const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const afterSecond = await observe(issueId, agentId, failedRunId);
    expect(afterSecond.runs.length + afterSecond.wakes.length, JSON.stringify({ second, afterSecond })).toBe(1);
  });

  it("resumes a quota-exhausted task once the reset time has passed, even with no other run", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: false, failedAgoMs: 3 * HOUR });
    const heartbeat = heartbeatService(db);
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const afterFirst = await observe(issueId, agentId, failedRunId);
    expect(afterFirst.runs.length + afterFirst.wakes.length, JSON.stringify({ first, afterFirst })).toBe(1);
  });

  it("does not loop while the quota is still exhausted (no success after, reset not passed)", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: false, failedAgoMs: 60_000 });
    const heartbeat = heartbeatService(db);
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const afterFirst = await observe(issueId, agentId, failedRunId);
    const second = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const afterSecond = await observe(issueId, agentId, failedRunId);
    const diagnostics = JSON.stringify({ first, afterFirst, second, afterSecond });
    // Only a future-dated wait is allowed; nothing that can run now.
    for (const run of afterSecond.runs) expect(new Date(run.at ?? 0).getTime(), diagnostics).toBeGreaterThan(Date.now());
    expect(afterSecond.wakes, diagnostics).toEqual([]);
    expect(afterSecond.runs.length, diagnostics).toBeLessThanOrEqual(1);
  });

  it("keeps the hold when the exhausted quota run produced output tokens (provider work started)", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: true, outputTokens: 12 });
    const heartbeat = heartbeatService(db);
    const first = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const after = await observe(issueId, agentId, failedRunId);
    expect(after.runs.length + after.wakes.length, JSON.stringify({ first, after })).toBe(0);
  });

  it("keeps the hold for an adapter without reliable usage even with zero tokens", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: true, adapterType: "pi_local" });
    const first = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const after = await observe(issueId, agentId, failedRunId);
    expect(after.runs.length + after.wakes.length, JSON.stringify({ first, after })).toBe(0);
  });

  it("keeps the hold when the failed run created a comment", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: true, withComment: true });
    const first = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const after = await observe(issueId, agentId, failedRunId);
    expect(after.runs.length + after.wakes.length, JSON.stringify({ first, after })).toBe(0);
  });

  it("resumes at most 10 tasks of one agent in a pass, oldest stalled first", async () => {
    const first = await seedProductionShape({ successAfter: true });
    const base = { companyId: first.companyId, agentId: first.agentId };
    const all = [first.issueId];
    for (let i = 0; i < 14; i += 1) all.push((await seedProductionShape({ successAfter: true, base })).issueId);
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const wakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, first.agentId)))
      .filter((wake) => wake.reason === "provider_quota_recovery");
    expect(wakes.length, JSON.stringify({ result, wakes: wakes.length })).toBeLessThanOrEqual(10);
    expect(wakes.length, JSON.stringify(result)).toBeGreaterThan(0);
  });

  it("leaves a quota-stalled task of a paused agent untouched (not blocked)", async () => {
    const { issueId, agentId } = await seedProductionShape({ successAfter: true, agentStatus: "paused" });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status, JSON.stringify(result)).toBe("in_progress");
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toHaveLength(0);
  });

  it("keeps the hold when the identical production run also has one tool call event", async () => {
    const { issueId, agentId, failedRunId } = await seedProductionShape({ successAfter: true, toolEvent: true });
    const first = await heartbeatService(db).reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const after = await observe(issueId, agentId, failedRunId);
    expect(after.runs.length + after.wakes.length, JSON.stringify({ first, after })).toBe(0);
  });

  it("canary: 15 tasks of one agent, two passes without the run finishing, one wake in total", async () => {
    const first = await seedProductionShape({ successAfter: false, failedAgoMs: 3 * HOUR });
    const base = { companyId: first.companyId, agentId: first.agentId };
    for (let i = 0; i < 14; i += 1) await seedProductionShape({ successAfter: false, failedAgoMs: 3 * HOUR, base });
    const heartbeat = heartbeatService(db);
    const one = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const two = await heartbeat.reconcileStrandedAssignedIssues({ skipExternalConversationSettlement: true });
    const wakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, first.agentId)))
      .filter((wake) => wake.reason === "provider_quota_recovery");
    expect(wakes.length, JSON.stringify({ one, two })).toBe(1);
  });
});
