import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  costEvents,
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => mockTelemetryClient,
}));

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres AGE-6889 regression tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// AGE-6889: a reassignment wake was merged into an orphaned deferred wake and
// the issue sat for 8 hours with no run. The sequence below replays the four
// transitions of that incident against the real heartbeat and recovery services.
describeEmbeddedPostgres("AGE-6889 regression: reassignment wake fused into an orphaned deferred wake", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-age-6889-regression-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    runningProcesses.clear();
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const elevenMinutes = 11 * 60_000;

  async function seed() {
    const companyId = randomUUID();
    const mdAgentId = randomUUID();
    const cioAgentId = randomUUID();
    const issueId = randomUUID();
    const mdRunId = randomUUID();
    const cioBusyRunId = randomUUID();
    const cioSourceIssueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    // Both agents allow one run at a time and keep that slot busy with an
    // unrelated running run, so queued runs stay queued and are observable.
    const busy = { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } };
    await db.insert(agents).values(
      [
        { id: mdAgentId, name: "Merge & Deploy" },
        { id: cioAgentId, name: "CIO" },
      ].map((agent) => ({
        ...agent,
        companyId,
        role: "engineer",
        status: "idle" as const,
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: busy,
        permissions: {},
      })),
    );
    // The CIO hands the issue back to MD through the PATCH route, so it holds
    // the company-wide assignment permission a real CIO has.
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: cioAgentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "agent",
      principalId: cioAgentId,
      permissionKey: "tasks:assign",
    });
    await db.insert(heartbeatRuns).values(
      [
        { agentId: mdAgentId, id: randomUUID(), contextSnapshot: { wakeReason: "test_busy_slot" } },
        // The CIO's busy run works on its own issue: the PATCH it issues on the
        // release issue is the cross-issue write of AGE-6889.
        {
          agentId: cioAgentId,
          id: cioBusyRunId,
          contextSnapshot: { issueId: cioSourceIssueId, taskId: cioSourceIssueId, wakeReason: "test_busy_slot" },
        },
      ].map(({ agentId, id, contextSnapshot }) => ({
        id,
        companyId,
        agentId,
        invocationSource: "automation" as const,
        triggerDetail: "system" as const,
        status: "running" as const,
        contextSnapshot,
        startedAt: new Date(),
      })),
    );

    // MD is working on the issue and holds its execution lock.
    await db.insert(heartbeatRuns).values({
      id: mdRunId,
      companyId,
      agentId: mdAgentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Release PR",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: mdAgentId,
      responsibleUserId: "responsible-user",
      executionRunId: mdRunId,
      executionAgentNameKey: "merge & deploy",
      executionLockedAt: new Date(),
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
    });
    await db.insert(issues).values({
      id: cioSourceIssueId,
      companyId,
      title: "CIO review",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: cioAgentId,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: `${issuePrefix}-2`,
    });

    return { companyId, mdAgentId, cioAgentId, issueId, mdRunId, cioBusyRunId };
  }

  // The CIO's cross-issue PATCH goes through the real issue route, authenticated
  // as the CIO from the run it is busy with on another issue.
  function appAsAgent(companyId: string, agentId: string, runId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "agent", source: "agent_key", companyId, agentId, runId };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  function wakeFor(issueId: string, reason: string) {
    return {
      source: "automation" as const,
      triggerDetail: "system" as const,
      reason,
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: reason },
      requestedByActorType: "user" as const,
      requestedByActorId: "local-board",
    };
  }

  // Transitions 1 and 2: a comment arrives while MD runs, so MD's wake is
  // deferred; MD then reassigns the issue to the CIO and its run is stopped
  // before the reassignment, leaving MD's deferred wake orphaned.
  async function commentThenReassignToCio(seeded: Awaited<ReturnType<typeof seed>>) {
    const { mdAgentId, cioAgentId, issueId, mdRunId } = seeded;
    const heartbeat = heartbeatService(db);

    // MD's run is a live process while the comment arrives, so the comment
    // wake waits behind it instead of being treated as a zombie target.
    runningProcesses.set(mdRunId, { child: {} as never, graceSec: 0, processGroupId: null });
    const [comment] = await db
      .insert(issueComments)
      .values({ companyId: seeded.companyId, issueId, authorUserId: "local-board", body: "Ready to merge?" })
      .returning();
    const commentWake = wakeFor(issueId, "issue_commented");
    expect(
      await heartbeat.wakeup(mdAgentId, {
        ...commentWake,
        payload: { ...commentWake.payload, commentId: comment!.id },
        contextSnapshot: { ...commentWake.contextSnapshot, commentId: comment!.id },
      }),
    ).toBeNull();
    // The process exits before the run is cancelled for the reassignment.
    runningProcesses.delete(mdRunId);
    const [orphan] = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.agentId, mdAgentId),
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
        ),
      );
    expect(orphan).toBeDefined();

    await heartbeat.cancelRun(mdRunId, "Cancelled before issue reassignment", {
      errorCode: "issue_reassigned",
      // The provider stopped cleanly with settled actions, as in the AGE-6889
      // incident: the stop leaves no legacy reconciliation hold on the issue.
      resultJson: {
        reassignmentStopConfirmed: true,
        executionCancellation: { state: "acknowledged" },
        executionRecovery: {
          kind: "interrupted",
          providerStopped: true,
          sessionPreserved: true,
          actionOutcomes: "settled",
        },
      },
      eventPayload: { issueId },
    });
    await db
      .update(issues)
      .set({ assigneeAgentId: cioAgentId, status: "blocked" })
      .where(eq(issues.id, issueId));

    const [stillOrphan] = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, orphan!.id));
    expect(stillOrphan?.status).toBe("deferred_issue_execution");
    return orphan!.id;
  }

  async function runsOfIssue(issueId: string) {
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        invocationSource: heartbeatRuns.invocationSource,
      })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`);
  }

  async function activeRunsOf(issueId: string, agentId: string) {
    return (await runsOfIssue(issueId)).filter(
      (run) => run.agentId === agentId && (run.status === "queued" || run.status === "running"),
    );
  }

  async function ageWake(wakeId: string, ageMs: number) {
    const at = new Date(Date.now() - ageMs);
    await db
      .update(agentWakeupRequests)
      .set({ requestedAt: at, createdAt: at, updatedAt: at })
      .where(eq(agentWakeupRequests.id, wakeId));
  }

  it("gives MD a run in one pass after the four AGE-6889 transitions and never duplicates it", async () => {
    const seeded = await seed();
    const { companyId, mdAgentId, cioAgentId, issueId, cioBusyRunId } = seeded;
    const heartbeat = heartbeatService(db);
    const orphanWakeId = await commentThenReassignToCio(seeded);

    // Transition 3: the blocker closes and the CIO is woken. The CIO is busy
    // with the run that will issue the cross-issue PATCH, so its wake becomes a
    // queued run that has not claimed the execution lock yet.
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
    const cioRun = await heartbeat.wakeup(cioAgentId, wakeFor(issueId, "issue_blockers_resolved"));
    expect(cioRun).toMatchObject({ agentId: cioAgentId, status: "queued" });
    const [lockBeforePatch] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(lockBeforePatch?.executionRunId).toBeNull();

    // Transition 4: the CIO's cross-issue PATCH hands the issue back to MD. The
    // route only stops running runs, so the CIO's queued run survives until
    // the assignment wake the route emits for MD is admitted.
    const patch = await request(appAsAgent(companyId, cioAgentId, cioBusyRunId))
      .patch(`/api/issues/${issueId}`)
      .send({ assigneeAgentId: mdAgentId });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);

    // MD gets its run straight from the route's assignment wake, without a
    // manual wake.
    const mdRun = await vi.waitFor(
      async () => {
        const [run] = await activeRunsOf(issueId, mdAgentId);
        if (!run) throw new Error("MD has no run yet");
        return run;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(mdRun).toMatchObject({ status: "queued", invocationSource: "assignment" });
    expect(await activeRunsOf(issueId, mdAgentId)).toHaveLength(1);
    const assignmentWakes = await db
      .select({
        source: agentWakeupRequests.source,
        status: agentWakeupRequests.status,
        payload: agentWakeupRequests.payload,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(
        and(eq(agentWakeupRequests.agentId, mdAgentId), eq(agentWakeupRequests.reason, "issue_assigned")),
      );
    expect(assignmentWakes).toHaveLength(1);
    expect(assignmentWakes[0]).toMatchObject({
      source: "assignment",
      runId: mdRun.id,
      payload: expect.objectContaining({ issueId, mutation: "update" }),
    });
    const [cioAfter] = (await runsOfIssue(issueId)).filter((run) => run.id === cioRun!.id);
    expect(cioAfter).toMatchObject({ status: "cancelled", errorCode: "lock_released_on_reassignment" });
    const [lockAfterPatch] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(lockAfterPatch?.executionRunId).not.toBe(cioRun!.id);

    // The assignment wake was not merged into the orphaned comment wake.
    const [orphan] = await db
      .select({ coalescedCount: agentWakeupRequests.coalescedCount })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, orphanWakeId));
    expect(orphan?.coalescedCount).toBe(0);

    // Every safety net runs twice with the orphaned wake already past the
    // liveness window: MD's run is the live path and nothing is duplicated.
    await ageWake(orphanWakeId, elevenMinutes);
    for (let pass = 0; pass < 2; pass += 1) {
      const recovery = await heartbeat.reconcileStrandedAssignedIssues();
      expect(recovery.orphanDeferredPromoted).toBe(0);
      expect(recovery.assignmentDispatched).toBe(0);
      await heartbeat.resumeQueuedRunsForAgent(companyId, cioAgentId);
      await heartbeat.resumeQueuedRunsForAgent(companyId, mdAgentId);
      expect(await activeRunsOf(issueId, mdAgentId)).toHaveLength(1);
      expect(await activeRunsOf(issueId, cioAgentId)).toHaveLength(0);
    }
    const [orphanAfterPasses] = await db
      .select({ coalescedCount: agentWakeupRequests.coalescedCount })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, orphanWakeId));
    expect(orphanAfterPasses?.coalescedCount).toBe(0);
  });

  it("does not count the expired orphaned wake as a live path when MD's assignment wake never arrives", async () => {
    const seeded = await seed();
    const { mdAgentId, issueId } = seeded;
    const heartbeat = heartbeatService(db);
    const orphanWakeId = await commentThenReassignToCio(seeded);

    // The issue is handed back to MD with no wake at all, and the orphaned
    // comment wake is older than the liveness window.
    await db
      .update(issues)
      .set({ assigneeAgentId: mdAgentId, status: "todo" })
      .where(eq(issues.id, issueId));
    await ageWake(orphanWakeId, elevenMinutes);

    const first = await heartbeat.reconcileStrandedAssignedIssues();
    expect(first.orphanDeferredPromoted).toBe(1);
    const mdRuns = await activeRunsOf(issueId, mdAgentId);
    expect(mdRuns).toHaveLength(1);

    const second = await heartbeat.reconcileStrandedAssignedIssues();
    expect(second.orphanDeferredPromoted).toBe(0);
    expect(second.assignmentDispatched).toBe(0);
    expect(await activeRunsOf(issueId, mdAgentId)).toEqual(mdRuns);
  });
});
