import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  agents,
  agentRuntimeState,
  activityLog,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
const mockTrackAgentTaskRun = vi.hoisted(() => vi.fn());

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => mockTelemetryClient,
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentTaskRun: mockTrackAgentTaskRun,
  };
});

import { heartbeatService } from "../services/heartbeat.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat stale-queued tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat phantom queued run on task wake (AGE-10928)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-stale-queued-int-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("cancels an old queued run holding the issue lock (agent idle) and starts a new run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const oldRunId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const old = new Date(Date.now() - 60 * 60 * 1000);

    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId, companyId, agentId, source: "assignment", status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: oldRunId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "queued", wakeupRequestId, createdAt: old, updatedAt: old,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Phantom queued run", status: "todo", priority: "medium",
      assigneeAgentId: agentId, executionRunId: oldRunId, executionAgentNameKey: "coder",
      executionLockedAt: old, issueNumber: 1, identifier: `${issuePrefix}-1`,
    });

    const newRun = await heartbeat.wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "user", requestedByActorId: "local-board",
    });

    expect(newRun).not.toBeNull();
    expect(newRun!.id).not.toBe(oldRunId);

    const oldRun = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, oldRunId)).then((r) => r[0] ?? null);
    expect(oldRun?.status).toBe("cancelled");
    expect(oldRun?.errorCode).toBe("stale_queued_run");

    const oldWake = await db.select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).then((r) => r[0] ?? null);
    expect(oldWake?.status).toBe("cancelled");

    const issue = await db.select({ executionRunId: issues.executionRunId })
      .from(issues).where(eq(issues.id, issueId)).then((r) => r[0] ?? null);
    expect(issue?.executionRunId).not.toBe(oldRunId);
  });
});
