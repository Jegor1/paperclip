import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createReleaseIssueExecution } from "../../modules/wake-queue/application/use-cases.js";
import { createPostgresWakeQueueAdapter } from "../../modules/wake-queue/adapters/postgres.js";
import { deferWakeBehindExecutionOwner, promoteWakesDeferredBehindExecutionOwner } from "./execution-owner-wakes.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping execution owner wake tests: ${support.reason}`);

describe.skipIf(!support.supported)("wakes deferred behind an execution owner (environment lease)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-execution-owner-wakes");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function fixture() {
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    const [company] = await db.insert(companies).values({ name: `Co ${suffix}`, issuePrefix: `E${suffix}`, defaultResponsibleUserId: "u1" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "A", role: "engineer", status: "active", adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "T", status: "todo", priority: "medium", assigneeAgentId: agent.id }).returning();
    const [oldRun] = await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: company.id, agentId: agent.id, invocationSource: "assignment", status: "succeeded", contextSnapshot: { issueId: issue.id } }).returning();
    await db.update(issues).set({ executionRunId: oldRun.id, checkoutRunId: oldRun.id }).where(eq(issues.id, issue.id));
    return { company, agent, issue, oldRun };
  }
  const timerRequest = (f: { company: { id: string }; agent: { id: string }; issue: { id: string } }) => ({
    companyId: f.company.id, agentId: f.agent.id, source: "timer", triggerDetail: "system", reason: "heartbeat_timer",
    payload: { issueId: f.issue.id, _paperclipWakeContext: { issueId: f.issue.id, wakeReason: "heartbeat_timer" } },
  });
  const blockedBy = { cause: "execution_owner_active" } as const;

  it("stores the timer wake as deferred, not terminal skipped, and coalesces repeats", async () => {
    const f = await fixture();
    await db.transaction(async (tx) => {
      await deferWakeBehindExecutionOwner(tx as unknown as Db, { issueId: f.issue.id, request: timerRequest(f), blockerCause: blockedBy.cause, condition: { message: "previous execution has not released its environment lease" }, coalesce: true });
      await deferWakeBehindExecutionOwner(tx as unknown as Db, { issueId: f.issue.id, request: timerRequest(f), blockerCause: blockedBy.cause, condition: { message: "previous execution has not released its environment lease" }, coalesce: true });
    });
    const rows = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.company.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "deferred_issue_execution", coalescedCount: 1, finishedAt: null });
  });

  it("promotes the deferred wake to a queued run once the lease is released, and not before", async () => {
    const f = await fixture();
    await db.insert(agentWakeupRequests).values({ ...timerRequest(f), status: "deferred_issue_execution", requestedByActorType: "system",
      payload: { ...timerRequest(f).payload, executionWait: { blockerCause: "execution_owner_active" } } });
    const release = createReleaseIssueExecution({
      issueLock: createPostgresWakeQueueAdapter(db, {
        resolveResponsibleUserId: async () => "u1",
        getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
        resolveSessionBeforeForWakeup: async () => null,
      }),
      recovery: { escalateStrandedAssignedIssue: async () => {}, escalateStrandedRecoveryIssueInPlace: async () => {} },
    });
    const releaseRun = vi.fn(async (run: { id: string; companyId: string }) => { await release({ companyId: run.companyId, runId: run.id, now: new Date() }); });
    const getExecutionBlocker = vi.fn(async () => ({ cause: "execution_owner_active" }) as never);
    const deps = { getExecutionBlocker, releaseRun };

    // Lease still held: nothing may be promoted.
    expect(await promoteWakesDeferredBehindExecutionOwner(db, { companyId: f.company.id, issueId: f.issue.id }, deps)).toBe(false);
    expect(releaseRun).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.status, "queued")))).toHaveLength(0);

    // Lease released.
    getExecutionBlocker.mockResolvedValue(null as never);
    expect(await promoteWakesDeferredBehindExecutionOwner(db, { companyId: f.company.id, issueId: f.issue.id }, deps)).toBe(true);
    const queued = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.company.id), eq(heartbeatRuns.status, "queued")));
    expect(queued).toHaveLength(1);
    expect(queued[0].contextSnapshot).toMatchObject({ issueId: f.issue.id });
  });
});
