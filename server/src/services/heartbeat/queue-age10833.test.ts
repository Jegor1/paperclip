// AGE-10833: continuation runs must never stay `queued` forever.
//
// Reproduces the production incident (Jegor diagnosis, 2026-12-23): system
// continuation wakes without `retryOfRunId` — and retries born from cancelled
// system continuations — fell into the chat-control verification as
// "unresolved", so claimQueuedRun deferred them silently and they blocked the
// global queue. On the pre-fix code these tests fail (the run stays queued /
// the proof resolves "unresolved" / the sweep export does not exist).
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueue } from "./queue.js";
import { readChatControlRecoveryStop } from "../chat-control-recovery-stop.js";
import { createHeartbeatQueueTestDependencies as callbacks } from "../../__tests__/helpers/heartbeat-queue.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_QUEUE_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping AGE-10833 continuation queue tests: ${support.reason}`);

describe.skipIf(!support.supported)("AGE-10833 continuation runs never stay queued silently", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-age-10833-continuation");
    db = createDb(external ?? database!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    // AGE-10833: il CASCADE reaching here tables with TRUNCATE triggers (clipcity_ledger append-only,
    // verifica.revisioni, verifica.issue_verifiche). Disabilitiamo i trigger per la pulizia.
    await db.execute(sql`set session_replication_role = replica`);
    await db.execute(sql`truncate table companies restart identity cascade`);
    await db.execute(sql`set session_replication_role = origin`);
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Age 10833", issuePrefix: "A83" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Continuation agent", role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60 } } }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Continuation task", status: "todo", assigneeAgentId: agent.id }).returning();
    return { company, agent, issue };
  }

  async function systemContinuationWake(input: {
    companyId: string; agentId: string; status: string;
    payload: Record<string, unknown>;
  }) {
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: input.companyId, agentId: input.agentId, source: "automation",
      requestedByActorType: "system", requestedByActorId: null,
      reason: "issue_continuation_needed", status: input.status, payload: input.payload,
    }).returning();
    return wake;
  }

  it("claims a root system continuation with queued comments that has no retryOfRunId", async () => {
    const { company, agent, issue } = await fixture();
    const [comment] = await db.insert(issueComments).values({ companyId: company.id, issueId: issue.id,
      body: "Continuation comment", authorAgentId: agent.id }).returning();
    const wake = await systemContinuationWake({
      companyId: company.id, agentId: agent.id, status: "queued",
      payload: { issueId: issue.id, _paperclipWakeContext: { issueId: issue.id,
        wakeReason: "issue_continuation_needed", wakeCommentIds: [comment.id],
        wakeCommentId: comment.id, commentId: comment.id } },
    });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "queued",
      invocationSource: "automation", wakeupRequestId: wake.id,
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_continuation_needed",
        wakeCommentIds: [comment.id], responsibleUserId: "age-10833-operator" },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));

    // The verification branch itself: a system continuation root without
    // retryOfRunId is new work, never an unresolved proof.
    const proof = await readChatControlRecoveryStop(db, {
      companyId: company.id, agentId: agent.id, issueId: issue.id, sourceRunId: run.id,
    });
    expect(proof).toEqual({ kind: "clear" });

    const deps = callbacks(db);
    deps.getAgent.mockResolvedValue(agent);
    const claimed = await createHeartbeatQueue(db, deps).claimQueuedRun(run);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(after.status).toBe("running");
    expect(claimed?.id).toBe(run.id);
  });

  it("claims a retry of a cancelled system continuation (continuation -> cancelled -> retry)", async () => {
    const { company, agent, issue } = await fixture();
    const wakeA = await systemContinuationWake({
      companyId: company.id, agentId: agent.id, status: "cancelled",
      payload: { issueId: issue.id, _paperclipWakeContext: { issueId: issue.id, wakeReason: "issue_continuation_needed" } },
    });
    const [runA] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "cancelled",
      invocationSource: "automation", wakeupRequestId: wakeA.id, finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_continuation_needed", responsibleUserId: "age-10833-operator" },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: runA.id }).where(eq(agentWakeupRequests.id, wakeA.id));

    const wakeB = await systemContinuationWake({
      companyId: company.id, agentId: agent.id, status: "queued",
      payload: { issueId: issue.id, _paperclipWakeContext: { issueId: issue.id, wakeReason: "issue_continuation_needed" } },
    });
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "queued",
      invocationSource: "automation", wakeupRequestId: wakeB.id, retryOfRunId: runA.id,
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_continuation_needed",
        retryOfRunId: runA.id, responsibleUserId: "age-10833-operator" },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: runB.id }).where(eq(agentWakeupRequests.id, wakeB.id));

    // Walking the chain B -> A must reach "clear": A is itself a root system
    // continuation, so cancelling it does not poison its retry.
    const proof = await readChatControlRecoveryStop(db, {
      companyId: company.id, agentId: agent.id, issueId: issue.id, sourceRunId: runB.id,
    });
    expect(proof).toEqual({ kind: "clear" });

    const deps = callbacks(db);
    deps.getAgent.mockResolvedValue(agent);
    await createHeartbeatQueue(db, deps).claimQueuedRun(runB);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runB.id));
    expect(after.status).toBe("running");
  });

  it("sweepOverdueQueuedRuns cancels a queued run older than two hours with the recorded deferral reason", async () => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "queued", invocationSource: "automation",
      contextSnapshot: { wakeReason: "issue_continuation_needed" },
      runnerProfileJson: { claimDeferral: { version: 1, reason: "global_run_admission_busy", at: new Date().toISOString() } },
    }).returning();
    await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) }).where(eq(heartbeatRuns.id, run.id));

    const deps = callbacks(db);
    const queue = createHeartbeatQueue(db, deps);
    expect(await queue.sweepOverdueQueuedRuns()).toBe(1);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(after.status).toBe("cancelled");
    expect(after.errorCode).toBe("queued_run_age_limit");
    expect(after.error).toContain("global_run_admission_busy");
    expect(deps.setWakeupStatus).toHaveBeenCalledWith(null, "skipped", expect.anything());
    // A second pass finds nothing left: fresh runs are never touched.
    expect(await queue.sweepOverdueQueuedRuns()).toBe(0);
  });

  it("resumeQueuedRuns sweeps an overdue queued run even without a wake (server wiring)", async () => {
    const { company, agent } = await fixture();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status: "queued", invocationSource: "automation",
      contextSnapshot: { wakeReason: "issue_continuation_needed" },
    }).returning();
    await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) }).where(eq(heartbeatRuns.id, run.id));

    const deps = callbacks(db);
    // resumeQueuedRuns → sweepOverdueQueuedRuns → cancelQueuedRunForAgeLimit needs getAgent to find the agent
    deps.getAgent = vi.fn(async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0] ?? null);
    await createHeartbeatQueue(db, deps).resumeQueuedRuns();
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(after.status).toBe("cancelled");
    expect(after.errorCode).toBe("queued_run_age_limit");
    expect(after.error).toContain("without a recorded deferral reason");
  });
});