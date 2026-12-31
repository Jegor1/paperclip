import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";


// Un task nuovo senza «## Verifica» non si lavora (AGE-5163): la prova del riavvio vero parte da un task che ce l'ha.
const VERIFICA = "Task di prova.\n\n## Verifica\n- la run di riavvio chiama l'adapter e il task non resta bloccato";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_input?: unknown) => ({
    exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Resumed after the AI connection came back.",
    provider: "test", model: "test-model",
  })),
);
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  const adapter = () => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute });
  return { ...actual, getServerAdapter: vi.fn(adapter), findActiveServerAdapter: vi.fn(adapter) };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { aiConnectionRecoveryService } from "../services/recovery/ai-connection-recovery.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("AI-connection recovery with the real wake queue", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ai-connection-recovery-heartbeat-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  // One test, one throwaway database: the rows stay until tempDb.cleanup().
  afterEach(async () => { await drainHeartbeatRunsToQuiescence(db, heartbeatService(db)); });
  afterAll(async () => { await tempDb?.cleanup(); });

  it("the real wake queue accepts the wake for a task that was blocked and starts the original assignee on it", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const failedRunId = randomUUID();
    const prefix = `AH${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Wake Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "user-1" });
    await db.insert(authUsers).values({ id: "user-1", name: "Fixture user", email: "user-1@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "user-1", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", description: VERIFICA, status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` });
    const failedAt = new Date(Date.now() - 60 * 60_000);
    await db.insert(heartbeatRuns).values({
      id: failedRunId, companyId, agentId, invocationSource: "automation", status: "failed", errorCode: "configuration_incomplete",
      startedAt: failedAt, finishedAt: failedAt, createdAt: failedAt, responsibleUserId: "user-1",
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable", agentId } }, contextSnapshot: { issueId },
    });
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "configuration_validation", ownerType: "board", returnOwnerAgentId: agentId,
      previousOwnerAgentId: agentId, cause: "configuration_incomplete", fingerprint: `ai:${agentId}`,
      evidence: { latestRunId: failedRunId, previousStatus: "in_progress" }, nextAction: "Reconnect", wakePolicy: { type: "board_escalation" },
    });
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent", status: "pending", continuationPolicy: "wake_assignee",
      sourceRunId: failedRunId, payload: { purpose: "ai", requestingAgentId: agentId, serviceSlug: "anthropic" } } as never);

    const heartbeat = heartbeatService(db);
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup: heartbeat.wakeup, probe: async () => "ready" });
    const result = await svc.reconcile();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    expect(result.restored).toBe(1);
    const wake = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).find((row) => row.reason === "ai_connection_recovered");
    expect(wake, JSON.stringify(wake)).toMatchObject({ agentId, reason: "ai_connection_recovered", idempotencyKey: `ai_connection_recovered:${issueId}:${failedRunId}` });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const recoveryRun = runs.find((run) => run.id === wake?.runId);
    expect(recoveryRun, JSON.stringify(runs.map((r) => [r.status, r.errorCode]))).toBeTruthy();
    expect(recoveryRun!.contextSnapshot).toMatchObject({ issueId, wakeReason: "ai_connection_recovered", retryOfRunId: failedRunId });
    expect(recoveryRun!.responsibleUserId).toBe("user-1");
    expect(mockAdapterExecute, JSON.stringify({ status: recoveryRun!.status, errorCode: recoveryRun!.errorCode, error: recoveryRun!.error, runtimeMode: recoveryRun!.runtimeMode, result: recoveryRun!.resultJson })).toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue!.status).not.toBe("blocked");
    expect(issue!.assigneeAgentId).toBe(agentId);
  }, 60_000);
});
