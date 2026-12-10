import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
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
import { buildPaperclipWakePayload } from "../services/heartbeat.js";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres AGE-7846 tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// AGE-7846: in production the «blocco annullato» wake reached heartbeat.wakeup
// and was recorded as `skipped` / `issue_dependencies_blocked`, because the
// cancelled blocker still holds the relation and counts as unresolved. These
// tests drive the real PATCH route, the real post-commit action, the real
// heartbeat.wakeup and the real queue against embedded Postgres: no wakeup mock.
const CANCEL_COMMENT = "Annullato perché: la prova non serve più, il dipendente decide se togliere la relazione.";

describeEmbeddedPostgres("AGE-7846: wake of a cancelled blocker's dependent reaches a run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("issue-blocker-cancelled-wake-integration-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  // Each test seeds its own company and reads only its own agents' rows, so the
  // teardown just waits for the runs it started; the database goes in afterAll.
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    runningProcesses.clear();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const cancellerAgentId = randomUUID();
    const dependentAgentId = randomUUID();
    const blockerIssueId = randomUUID();
    const dependentIssueId = randomUUID();
    const cancellerRunId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    // One run at a time, slot kept busy by an unrelated running run: the
    // dependent's run stays `queued` and is observable.
    const busy = { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } };
    await db.insert(agents).values(
      [
        { id: cancellerAgentId, name: "Direzione" },
        { id: dependentAgentId, name: "Sviluppo" },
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
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "agent",
      principalId: cancellerAgentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "agent",
      principalId: cancellerAgentId,
      permissionKey: "tasks:assign",
    });
    await db.insert(heartbeatRuns).values(
      [
        // The canceller works on the blocker itself, as Direzione did in production.
        {
          agentId: cancellerAgentId,
          id: cancellerRunId,
          contextSnapshot: { issueId: blockerIssueId, taskId: blockerIssueId, wakeReason: "issue_assigned" },
        },
        { agentId: dependentAgentId, id: randomUUID(), contextSnapshot: { wakeReason: "test_busy_slot" } },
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
    await db.insert(issues).values([
      {
        id: blockerIssueId,
        companyId,
        title: "Blocco da annullare",
        status: "todo",
        priority: "low",
        assigneeAgentId: cancellerAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: dependentIssueId,
        companyId,
        title: "Task bloccato che deve ripartire",
        status: "blocked",
        priority: "low",
        assigneeAgentId: dependentAgentId,
        responsibleUserId: "responsible-user",
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: dependentIssueId,
      type: "blocks",
    });
    return { companyId, cancellerAgentId, dependentAgentId, blockerIssueId, dependentIssueId, cancellerRunId };
  }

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

  async function wakesFor(agentId: string) {
    return db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
  }

  it("cancelling the blocker through PATCH gives the dependent's assignee (another agent) a queued run", async () => {
    const seeded = await seed();

    const res = await request(appAsAgent(seeded.companyId, seeded.cancellerAgentId, seeded.cancellerRunId))
      .patch(`/api/issues/${seeded.blockerIssueId}`)
      .send({ status: "cancelled", comment: CANCEL_COMMENT });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const wakes = await wakesFor(seeded.dependentAgentId);
    const wake = wakes.find((row) =>
      row.idempotencyKey?.startsWith(`issue_blocker_cancelled:${seeded.dependentIssueId}:${seeded.blockerIssueId}:`),
    );
    expect(wake, JSON.stringify(wakes)).toBeDefined();
    expect(wake!.status).not.toBe("skipped");
    expect(wake!.reason).toBe("issue_blocker_cancelled");
    expect(wake!.runId).toBeTruthy();

    const [run] = await db
      .select({ status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wake!.runId!));
    expect(["queued", "running"]).toContain(run!.status);
    const context = run!.contextSnapshot as Record<string, unknown>;
    expect(context.issueId).toBe(seeded.dependentIssueId);
    expect(context.wakeReason).toBe("issue_blocker_cancelled");
    expect(context.dependencyBlockedInteraction).toBe(true);

    // The run's prompt must name the cancelled blocker and the relation
    // decision: this wake has no human comment to "respond or triage".
    const wakeCommentIds = [context.wakeCommentId, ...(Array.isArray(context.wakeCommentIds) ? context.wakeCommentIds : [])]
      .filter((value) => typeof value === "string" && value.length > 0);
    expect(wakeCommentIds).toEqual([]);
    const payload = await buildPaperclipWakePayload({
      db,
      companyId: seeded.companyId,
      contextSnapshot: context,
    });
    expect(payload).not.toBeNull();
    const prompt = renderPaperclipWakePrompt(payload);
    expect(prompt).toContain("- reason: issue_blocker_cancelled");
    expect(prompt).toContain(seeded.blockerIssueId);
    expect(prompt).toContain("This wake has no human comment to answer");
    expect(prompt).toContain("decide whether to remove the relation or replace the blocker");
    expect(prompt).toContain("remove the cancelled blocker from blockedByIssueIds");
  });

  it("the queued run is not cancelled as issue_dependencies_blocked when the slot frees up", async () => {
    const seeded = await seed();
    await request(appAsAgent(seeded.companyId, seeded.cancellerAgentId, seeded.cancellerRunId))
      .patch(`/api/issues/${seeded.blockerIssueId}`)
      .send({ status: "cancelled", comment: CANCEL_COMMENT })
      .expect(200);
    const wake = (await wakesFor(seeded.dependentAgentId)).find((row) => row.reason === "issue_blocker_cancelled");
    expect(wake?.runId).toBeTruthy();

    // Free the dependent agent's slot and let the real queue claim the run.
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(
        and(
          eq(heartbeatRuns.agentId, seeded.dependentAgentId),
          eq(heartbeatRuns.status, "running"),
        ),
      );
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const [run] = await db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wake!.runId!));
    expect(run!.errorCode).not.toBe("issue_dependencies_blocked");
    expect(run!.status).not.toBe("queued");
  });

  it("a forged blocker-cancelled wake on a live blocker is still skipped", async () => {
    const seeded = await seed();
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(seeded.dependentAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blocker_cancelled",
      payload: { issueId: seeded.dependentIssueId, cancelledBlockerIssueId: seeded.blockerIssueId },
      contextSnapshot: {
        issueId: seeded.dependentIssueId,
        taskId: seeded.dependentIssueId,
        cancelledBlockerIssueId: seeded.blockerIssueId,
        wakeReason: "issue_blocker_cancelled",
      },
      requestedByActorType: "agent",
      requestedByActorId: seeded.cancellerAgentId,
    });
    expect(run).toBeNull();
    const wakes = await wakesFor(seeded.dependentAgentId);
    expect(wakes.map((row) => [row.status, row.reason])).toEqual([["skipped", "issue_dependencies_blocked"]]);
  });
});
