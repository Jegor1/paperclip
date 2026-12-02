import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRelations, issueThreadInteractions } from "@paperclipai/db";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import {
  AI_CONNECTION_BLOCK_REASONS,
  aiConnectionRecoveryService,
  aiConnectionRetryDelayMs,
  agentUpdateTouchesAiConnection,
  isAiConnectionBlockFailure,
} from "../services/recovery/ai-connection-recovery.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("aiConnectionRetryDelayMs", () => {
  it("grows 2 min, 10 min, 30 min, 2 h and stops at 6 h", () => {
    const min = 60_000;
    expect([1, 2, 3, 4, 5, 6, 40].map((n) => aiConnectionRetryDelayMs(n))).toEqual([
      2 * min, 10 * min, 30 * min, 120 * min, 360 * min, 360 * min, 360 * min,
    ]);
  });
  it("starts at 10 minutes for pools and routers", () => {
    expect(aiConnectionRetryDelayMs(1, { unverifiable: true })).toBe(10 * 60_000);
    expect(aiConnectionRetryDelayMs(2, { unverifiable: true })).toBe(30 * 60_000);
  });
});

describe("agentUpdateTouchesAiConnection", () => {
  it.each([{ adapterType: "codex_local" }, { adapterConfig: { model: "x" } }, { runtimeConfig: { aiConnection: null } }])("is true for %j", (patch) => {
    expect(agentUpdateTouchesAiConnection(patch)).toBe(true);
  });
  it.each([{ title: "Nuovo" }, { name: "x", capabilities: "y" }, {}])("is false for %j", (patch) => {
    expect(agentUpdateTouchesAiConnection(patch)).toBe(false);
  });
});

describe("isAiConnectionBlockFailure", () => {
  it.each(AI_CONNECTION_BLOCK_REASONS)("recognizes %s as a reason or selection failure", (reason) => {
    expect(isAiConnectionBlockFailure({ errorCode: "configuration_incomplete", resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable", selectionFailure: reason } } })).toBe(true);
    expect(isAiConnectionBlockFailure({ errorCode: "configuration_incomplete", resultJson: { configurationIncomplete: { reason } } })).toBe(true);
  });
  it("rejects other configuration gaps and other error codes", () => {
    expect(isAiConnectionBlockFailure({ errorCode: "configuration_incomplete", resultJson: { configurationIncomplete: { reason: "secret_binding_missing" } } })).toBe(false);
    expect(isAiConnectionBlockFailure({ errorCode: "adapter_failed", resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } } })).toBe(false);
    expect(isAiConnectionBlockFailure({ errorCode: "configuration_incomplete", resultJson: null })).toBe(false);
  });
});

describeEmbeddedPostgres("aiConnectionRecoveryService", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ai-connection-recovery-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(agentWakeupRequests);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedBlocked(opts: { failedAt?: Date; reason?: string } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const prefix = `AC${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Conn Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` });
    const failedAt = opts.failedAt ?? new Date(Date.now() - 60 * 60_000);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "automation", status: "failed",
      errorCode: "configuration_incomplete", error: "Reconnect or validate the selected AI account",
      startedAt: failedAt, finishedAt: failedAt, createdAt: failedAt,
      resultJson: { configurationIncomplete: { reason: opts.reason ?? "ai_connection_unavailable", agentId } },
      contextSnapshot: { issueId },
    });
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "configuration_validation", ownerType: "board",
      returnOwnerAgentId: agentId, previousOwnerAgentId: agentId, cause: "configuration_incomplete",
      fingerprint: `ai:${agentId}`, evidence: { latestRunId: runId, previousStatus: "in_progress" },
      nextAction: "Reconnect the selected AI account", wakePolicy: { type: "board_escalation" },
    });
    return { companyId, agentId, issueId, runId };
  }

  it("queues the original assignee again once the connection is usable", async () => {
    const f = await seedBlocked();
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => "ready" });

    const result = await svc.reconcile();

    expect(result.restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(f.agentId, expect.objectContaining({
      reason: "ai_connection_recovered",
      payload: expect.objectContaining({ issueId: f.issueId }),
      idempotencyKey: `ai_connection_recovered:${f.issueId}:${f.runId}`,
    }));
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toMatchObject({ status: "resolved", outcome: "restored" });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorType).toBe("system");
  });

  function wakeStub() { return vi.fn(async () => ({ id: randomUUID() }) as never); }
  function svcWith(probe: "ready" | "not_ready" | "unverifiable", enqueueWakeup = wakeStub()) {
    return { enqueueWakeup, svc: aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => probe }) };
  }

  it("does nothing and writes nothing while the connection is still unusable", async () => {
    const f = await seedBlocked();
    const { svc, enqueueWakeup } = svcWith("not_ready");
    const result = await svc.reconcile();
    expect(result).toMatchObject({ restored: 0, waiting: 1 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action!.status).toBe("active");
  });

  it("uses the default probe: an agent without a managed AI connection is ready", async () => {
    await seedBlocked();
    const enqueueWakeup = wakeStub();
    const result = await aiConnectionRecoveryService(db, { enqueueWakeup }).reconcile();
    expect(result.restored).toBe(1);
  });

  it("restricts the check to one agent when the agent was just updated", async () => {
    const a = await seedBlocked();
    const b = await seedBlocked();
    const { svc, enqueueWakeup } = svcWith("ready");
    const result = await svc.reconcile({ agentId: a.agentId });
    expect(result.restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(a.agentId, expect.anything());
    expect(enqueueWakeup).not.toHaveBeenCalledWith(b.agentId, expect.anything());
  });

  it("an agent without a managed connection stays blocked when the last run failed for another reason", async () => {
    const f = await seedBlocked({ reason: "secret_binding_missing" });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(f).toBeTruthy();
  });

  it.each([...AI_CONNECTION_BLOCK_REASONS])("restores a task blocked for %s", async (reason) => {
    await seedBlocked({ reason });
    const { svc } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(1);
  });

  it("waits 2 minutes after the first failed run, then restores", async () => {
    await seedBlocked({ failedAt: new Date(Date.now() - 30_000) });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect(await svc.reconcile()).toMatchObject({ restored: 0, waiting: 1 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect((await svc.reconcile({ now: new Date(Date.now() + 3 * 60_000) })).restored).toBe(1);
  });

  it("the wait grows after consecutive failed runs and never storms", async () => {
    const f = await seedBlocked({ failedAt: new Date(Date.now() - 60 * 60_000) });
    // two earlier failed runs for the same issue: the latest is the 3rd consecutive failure (wait 30 min)
    for (const ageMin of [180, 120]) {
      const at = new Date(Date.now() - ageMin * 60_000);
      await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", status: "failed",
        errorCode: "configuration_incomplete", startedAt: at, finishedAt: at, createdAt: at,
        resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } }, contextSnapshot: { issueId: f.issueId } });
    }
    const failedAt = new Date(Date.now() - 20 * 60_000);
    await db.update(heartbeatRuns).set({ finishedAt: failedAt, createdAt: new Date(), }).where(eq(heartbeatRuns.id, f.runId));
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0); // 3rd failure: 30 min not elapsed
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect((await svc.reconcile({ now: new Date(Date.now() + 15 * 60_000) })).restored).toBe(1);
  });

  it("pools that cannot be probed wait at least 10 minutes", async () => {
    await seedBlocked({ failedAt: new Date(Date.now() - 5 * 60_000) });
    const { svc, enqueueWakeup } = svcWith("unverifiable");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect((await svc.reconcile({ now: new Date(Date.now() + 6 * 60_000) })).restored).toBe(1);
  });

  it("an open blocker keeps the task blocked", async () => {
    const f = await seedBlocked();
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocker", status: "todo", priority: "medium", issueNumber: 2, identifier: `X-${blockerId.slice(0, 6)}` });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it.each(["paused", "terminated"] as const)("a %s agent is not woken", async (status) => {
    const f = await seedBlocked();
    await db.update(agents).set({ status }).where(eq(agents.id, f.agentId));
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("an interaction waiting for an answer keeps the task blocked", async () => {
    const f = await seedBlocked();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "ask_user_questions", status: "pending",
      continuationPolicy: "wake_assignee", payload: {} } as never);
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("another recovery cause (missing secrets) is left to the operator", async () => {
    const f = await seedBlocked();
    await db.update(issueRecoveryActions).set({ cause: "workspace_validation_failed" }).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("a wake already queued for the task is not doubled and a second pass restores once", async () => {
    const f = await seedBlocked();
    const { svc, enqueueWakeup } = svcWith("ready");
    await svc.reconcile();
    await svc.reconcile();
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(1);
  });

  it("restores at most `limit` tasks per pass and the rest on the next pass", async () => {
    for (let i = 0; i < 3; i += 1) await seedBlocked();
    const { svc } = svcWith("ready");
    expect((await svc.reconcile({ limit: 2 })).restored).toBe(2);
    expect((await svc.reconcile({ limit: 2 })).restored).toBe(1);
  });
});
