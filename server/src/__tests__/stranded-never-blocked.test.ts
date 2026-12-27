import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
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

describeEmbeddedPostgres("stranded assigned work is never moved to blocked (AGE-11875 H2)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stranded-never-blocked-");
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

  async function seed(input: {
    status: "todo" | "in_progress";
    retryReason: "assignment_recovery" | "issue_continuation_needed";
    runErrorCode: string;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date("2026-03-19T00:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix,
      defaultResponsibleUserId: "responsible-user", requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "CodexCoder", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId, companyId, agentId, source: "assignment", triggerDetail: "system",
      reason: input.retryReason === "assignment_recovery" ? "issue_assignment_recovery" : "issue_assigned",
      payload: { issueId }, status: "failed", runId, claimedAt: now,
      finishedAt: new Date("2026-03-19T00:05:00.000Z"), error: "run failed before issue advanced",
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "failed", wakeupRequestId,
      contextSnapshot: {
        issueId, taskId: issueId,
        wakeReason: input.retryReason === "assignment_recovery" ? "issue_assignment_recovery" : input.retryReason,
        retryReason: input.retryReason,
      },
      startedAt: now, finishedAt: new Date("2026-03-19T00:05:00.000Z"),
      updatedAt: new Date("2026-03-19T00:05:00.000Z"),
      errorCode: input.runErrorCode, error: "run failed before issue advanced",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Recover stranded assigned work", status: input.status,
      priority: "medium", assigneeAgentId: agentId,
      checkoutRunId: input.status === "in_progress" ? runId : null, executionRunId: null,
      responsibleUserId: "responsible-user", issueNumber: 1, identifier: `${issuePrefix}-1`,
      startedAt: input.status === "in_progress" ? now : null,
    });
    return { companyId, agentId, runId, issueId };
  }

  it.each([
    ["continuation retry already spent", { status: "in_progress", retryReason: "issue_continuation_needed", runErrorCode: "adapter_exit_code" }],
    ["dispatch retry already spent", { status: "todo", retryReason: "assignment_recovery", runErrorCode: "process_lost" }],
  ] as const)("keeps the status and queues a continuation when the %s", async (_name, input) => {
    const { agentId, issueId, runId } = await seed({ ...input });

    const result = await heartbeatService(db).reconcileStrandedAssignedIssues();
    expect(result.escalated).toBe(1);

    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.status).toBe(input.status);
    expect(issue?.assigneeAgentId).toBe(agentId);

    // visibility is kept: the recovery action and its system comment exist
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(actions.length).toBeGreaterThan(0);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.length).toBeGreaterThan(0);

    // ...and the work continues: a queued/scheduled run exists for the assignee
    const pending = await db.select().from(heartbeatRuns)
      .where(inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]));
    expect(pending.filter((run) => run.agentId === agentId && run.id !== runId)).not.toHaveLength(0);
  });
});
