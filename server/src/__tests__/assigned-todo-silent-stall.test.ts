import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  agentRuntimeState,
  budgetPolicies,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueRecoveryActions,
  issueTreeHoldMembers,
  issueTreeHolds,
  issues,
  projects,
  projectWorkspaces,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Acknowledged liveness escalation.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres assigned todo silent stall tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("assigned todo silent stall (AGE-7069)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-assigned-todo-silent-stall-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    vi.clearAllMocks();
    runningProcesses.clear();
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(workspaceOperations);
    await db.delete(issueComments);
    await db.delete(issueTreeHoldMembers);
    await db.delete(issueTreeHolds);
    await db.delete(issueRelations);
    await db.delete(issueRecoveryActions);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(budgetPolicies);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 30_000);

  const HOURS = 60 * 60 * 1000;

  // Mirrors AGE-6889: todo assigned to Merge & Deploy (idle) after the CTO's
  // wake for the same issue was cancelled by the stale-assignee gate.
  async function seedReassignedTodo(opts: {
    deferredWake?: { ageMs: number } | null;
    queuedWake?: { ageMs: number } | null;
  } = {}) {
    const companyId = randomUUID();
    const ctoId = randomUUID();
    const mergeId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: ctoId, companyId, name: "CTO", role: "cto", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      },
      {
        id: mergeId, companyId, name: "Merge & Deploy", role: "engineer", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      },
    ]);
    const createdAt = new Date(Date.now() - 9 * HOURS);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Assigned todo reassigned to an idle agent",
      status: "todo",
      priority: "high",
      assigneeAgentId: mergeId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      createdAt,
      updatedAt: new Date(Date.now() - 8 * HOURS),
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: ctoId,
      invocationSource: "assignment",
      status: "cancelled",
      error: "Stale assignee wake cancelled after the issue was reassigned.",
      errorCode: "issue_assignee_changed",
      startedAt: new Date(Date.now() - 8 * HOURS),
      finishedAt: new Date(Date.now() - 8 * HOURS + 1000),
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      resultJson: { timeoutSource: "stale_queued_run_gate" },
    });
    for (const [status, spec] of [
      ["deferred_issue_execution", opts.deferredWake],
      ["queued", opts.queuedWake],
    ] as const) {
      if (!spec) continue;
      const at = new Date(Date.now() - spec.ageMs);
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId: mergeId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        status,
        payload: { issueId, mutation: "update" },
        requestedByActorType: "user",
        requestedByActorId: "board",
        createdAt: at,
        updatedAt: at,
      });
    }
    return { companyId, ctoId, mergeId, issueId };
  }

  async function runsFor(agentId: string) {
    return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
  }

  it("dispatches an assigned todo whose only prior run belongs to another agent and was cancelled", async () => {
    const { mergeId, issueId } = await seedReassignedTodo();
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched + result.dispatchRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    expect(await runsFor(mergeId)).toHaveLength(1);
  });

  it("dispatches when an orphan deferred_issue_execution wake for the assignee is hours old and nothing holds the issue", async () => {
    const { mergeId, issueId } = await seedReassignedTodo({ deferredWake: { ageMs: 8 * HOURS } });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched + result.dispatchRequeued).toBe(1);
    expect(result.issueIds).toEqual([issueId]);
    expect(await runsFor(mergeId)).toHaveLength(1);
  });

  it("dispatches when an orphan queued wake for the assignee is hours old and no run exists", async () => {
    const { mergeId } = await seedReassignedTodo({ queuedWake: { ageMs: 8 * HOURS } });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched + result.dispatchRequeued).toBe(1);
    expect(await runsFor(mergeId)).toHaveLength(1);
  });

  it("is idempotent: a second sweep while the dispatched run is live adds no run or wake", async () => {
    const { mergeId } = await seedReassignedTodo({ deferredWake: { ageMs: 8 * HOURS } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await gate;
      return {
        exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "done", provider: "test", model: "test-model",
      };
    });
    const heartbeat = heartbeatService(db);
    try {
    const first = await heartbeat.reconcileStrandedAssignedIssues();
    expect(first.assignmentDispatched + first.dispatchRequeued).toBe(1);
    const wakesAfterFirst = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, mergeId));
    const runsAfterFirst = await runsFor(mergeId);
    expect(runsAfterFirst).toHaveLength(1);

    const second = await heartbeat.reconcileStrandedAssignedIssues();
    expect(second.assignmentDispatched + second.dispatchRequeued).toBe(0);
    expect(await runsFor(mergeId)).toHaveLength(1);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, mergeId)))
      .toHaveLength(wakesAfterFirst.length);
    } finally {
      release();
    }
  });

  it("leaves a fresh deferred wake alone (a real handoff in progress)", async () => {
    const { mergeId } = await seedReassignedTodo({ deferredWake: { ageMs: 30_000 } });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched + result.dispatchRequeued).toBe(0);
    expect(await runsFor(mergeId)).toHaveLength(0);
  });

  it("does not wake a todo with an unresolved blocker", async () => {
    const { companyId, mergeId, issueId } = await seedReassignedTodo();
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId, companyId, title: "Real blocker", status: "in_progress", priority: "medium",
      issueNumber: 2, identifier: `BLK-2-${blockerId.slice(0, 4)}`,
    });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.assignmentDispatched + result.dispatchRequeued).toBe(0);
    expect(await runsFor(mergeId)).toHaveLength(0);
  });
});
