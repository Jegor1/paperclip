import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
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
  async function seedProductionShape(opts: { successAfter: boolean; failedAgoMs?: number; outputTokens?: number }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const finished = new Date(Date.now() - (opts.failedAgoMs ?? 24 * HOUR));
    await db.insert(companies).values({
      id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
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
      usageJson: { inputTokens: 0, outputTokens: opts.outputTokens ?? 0 }, lastUsefulActionAt: null,
      resultJson: {
        stopReason: "adapter_failed",
        execution: {
          phase: "failed", cause: "provider_quota", attempt: 3, maxAttempts: 3,
          retryAt: new Date(finished.getTime() - 26_000).toISOString(), successorRunId: null,
        },
      },
      contextSnapshot: { issueId }, issueId, scopeKind: "issue",
    });
    if (opts.successAfter) {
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
});
