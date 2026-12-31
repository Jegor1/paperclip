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
import { and } from "drizzle-orm";
import { recoveryService } from "../services/recovery/service.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import {
  AI_CONNECTION_BLOCK_REASONS,
  aiConnectionRecoveryService,
  aiConnectionRetryDelayMs,
  agentUpdateTouchesAiConnection,
  readAiConnectionRecoveryConfig,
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

describe("readAiConnectionRecoveryConfig", () => {
  it("defaults to 10 restarts and 200 checks per pass, no dry run", () => {
    expect(readAiConnectionRecoveryConfig({})).toEqual({ limit: 10, checkLimit: 200, dryRun: false });
  });
  it("reads the environment and ignores invalid values", () => {
    expect(readAiConnectionRecoveryConfig({
      PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_PER_PASS: "3",
      PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_CHECKED: "50",
      PAPERCLIP_AI_CONNECTION_RECOVERY_DRY_RUN: "1",
    })).toEqual({ limit: 3, checkLimit: 50, dryRun: true });
    expect(readAiConnectionRecoveryConfig({ PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_PER_PASS: "abc", PAPERCLIP_AI_CONNECTION_RECOVERY_DRY_RUN: "0" }))
      .toEqual({ limit: 10, checkLimit: 200, dryRun: false });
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

  async function seedBlocked(opts: { failedAt?: Date; reason?: string; companyId?: string; agentId?: string; card?: boolean; adapterType?: string } = {}) {
    const companyId = opts.companyId ?? randomUUID();
    const agentId = opts.agentId ?? randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const prefix = `AC${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    if (!opts.companyId) await db.insert(companies).values({ id: companyId, name: "Conn Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    if (!opts.agentId) await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: opts.adapterType ?? "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const issueNumber = (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length + 1;
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber, identifier: `${prefix}-${issueNumber}` });
    const failedAt = opts.failedAt ?? new Date(Date.now() - 60 * 60_000);
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "automation", status: "failed",
      errorCode: "configuration_incomplete", error: "Reconnect or validate the selected AI account",
      startedAt: failedAt, finishedAt: failedAt, createdAt: failedAt, responsibleUserId: "user-1",
      resultJson: { configurationIncomplete: { reason: opts.reason ?? "ai_connection_unavailable", agentId } },
      contextSnapshot: { issueId },
    });
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "configuration_validation", ownerType: "board",
      returnOwnerAgentId: agentId, previousOwnerAgentId: agentId, cause: "configuration_incomplete",
      fingerprint: `ai:${agentId}:${issueId}`, evidence: { latestRunId: runId, previousStatus: "in_progress" },
      nextAction: "Reconnect the selected AI account", wakePolicy: { type: "board_escalation" },
    });
    // In production the failed run also opens a "reconnect your account" card with purpose ai.
    if (opts.card !== false) {
      await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "connection_intent", status: "pending",
        continuationPolicy: "wake_assignee", sourceRunId: runId,
        payload: { purpose: "ai", requestingAgentId: agentId, serviceSlug: "anthropic" } } as never);
    }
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
      // The run seed reads the responsible user from the failed run, as the real run would (resolveResponsibleUserIdForRunSeed)
      contextSnapshot: expect.objectContaining({ issueId: f.issueId, retryOfRunId: f.runId }),
    }));
    const [restoredIssue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(restoredIssue).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });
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

  it("keeps the task blocked and publishes the recovery path while the connection is unusable", async () => {
    const f = await seedBlocked();
    const { svc, enqueueWakeup } = svcWith("not_ready");
    const result = await svc.reconcile();
    expect(result).toMatchObject({ restored: 0, waiting: 1 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toMatchObject({ status: "active", ownerType: "system", cause: "configuration_incomplete",
      monitorPolicy: { type: "ai_connection_recovery" } });
  });

  it("gives three blocked connection failures an observable owner and resumes all three after repair", async () => {
    const samples = await Promise.all([
      seedBlocked({ reason: "ai_connection_unavailable" }),
      seedBlocked({ reason: "ai_connection_credential_not_shared" }),
      seedBlocked({ reason: "ai_connection_incompatible" }),
    ]);
    let restored = false;
    const enqueueWakeup = wakeStub();
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => restored ? "ready" : "not_ready" });

    expect((await svc.reconcile()).waiting).toBe(3);
    for (const sample of samples) {
      const action = await issueRecoveryActionService(db).getActiveForIssue(sample.companyId, sample.issueId);
      expect(action).toMatchObject({
        ownerType: "system", cause: "configuration_incomplete",
        nextAction: expect.stringContaining("wakes the original assignee automatically"),
        monitorPolicy: { type: "ai_connection_recovery" },
      });
    }

    restored = true;
    expect((await svc.reconcile()).restored).toBe(3);
    expect(enqueueWakeup).toHaveBeenCalledTimes(3);
    for (const sample of samples) {
      expect(enqueueWakeup).toHaveBeenCalledWith(sample.agentId, expect.objectContaining({
        reason: "ai_connection_recovered", payload: expect.objectContaining({ issueId: sample.issueId }),
      }));
      const [issue] = await db.select().from(issues).where(eq(issues.id, sample.issueId));
      expect(issue).toMatchObject({ status: "todo", assigneeAgentId: sample.agentId });
    }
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

  // --- Revisione 2/12 -----------------------------------------------------------------

  it("P1: the reconnect card (connection_intent, purpose ai) is not a wait: the task restarts and the card is closed", async () => {
    const f = await seedBlocked(); // the seed opens the card, like the failed run does in production
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    const [card] = await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.issueId, f.issueId), eq(issueThreadInteractions.kind, "connection_intent")));
    expect(card).toMatchObject({ status: "expired" });
    expect(card!.result).toMatchObject({ version: 1, outcome: "expired" });
    expect(card!.resolvedAt).toBeTruthy();
  });

  it("P1: a pending request_confirmation card still keeps the task blocked", async () => {
    const f = await seedBlocked();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending",
      continuationPolicy: "wake_assignee", payload: {} } as never);
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [card] = await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.issueId, f.issueId), eq(issueThreadInteractions.kind, "connection_intent")));
    expect(card!.status).toBe("pending");
  });

  it("P2: at most one task per agent at a time", async () => {
    const a = await seedBlocked();
    await seedBlocked({ companyId: a.companyId, agentId: a.agentId });
    await seedBlocked({ companyId: a.companyId, agentId: a.agentId });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("P2: an agent that already has a recovery wake in the queue is skipped", async () => {
    const a = await seedBlocked();
    await db.insert(agentWakeupRequests).values({ companyId: a.companyId, agentId: a.agentId, source: "automation", triggerDetail: "system",
      reason: "ai_connection_recovered", status: "queued", payload: { issueId: randomUUID() } });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("P2: an agent whose recovery run is still active is skipped", async () => {
    const a = await seedBlocked();
    await db.insert(heartbeatRuns).values({ companyId: a.companyId, agentId: a.agentId, invocationSource: "automation", status: "running",
      contextSnapshot: { issueId: randomUUID(), wakeReason: "ai_connection_recovered" } });
    const { svc, enqueueWakeup } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("P2: the default global limit is 10 per pass", async () => {
    for (let i = 0; i < 12; i += 1) await seedBlocked();
    const { svc } = svcWith("ready");
    expect((await svc.reconcile({ env: {} })).restored).toBe(10);
  });

  it("P2: the limit comes from the environment", async () => {
    for (let i = 0; i < 4; i += 1) await seedBlocked();
    const { svc } = svcWith("ready");
    expect((await svc.reconcile({ env: { PAPERCLIP_AI_CONNECTION_RECOVERY_MAX_PER_PASS: "3" } })).restored).toBe(3);
  });

  it("P2: dry run counts and logs the ready tasks per agent and adapter without waking anyone", async () => {
    const a = await seedBlocked({ adapterType: "opencode_local" });
    await seedBlocked({ companyId: a.companyId, agentId: a.agentId });
    await seedBlocked({ adapterType: "codex_local" });
    const log = { info: vi.fn(), warn: vi.fn() };
    const enqueueWakeup = wakeStub();
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => "ready", logger: log });
    const result = await svc.reconcile({ env: { PAPERCLIP_AI_CONNECTION_RECOVERY_DRY_RUN: "1" } });
    expect(result.restored).toBe(0);
    expect(result.dryRun?.ready).toBe(3);
    expect(result.dryRun?.byAgent).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: a.agentId, adapterType: "opencode_local", ready: 2 }),
      expect.objectContaining({ adapterType: "codex_local", ready: 1 }),
    ]));
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ dryRun: expect.objectContaining({ ready: 3 }) }), expect.any(String));
    const states = await db.select({ status: issues.status }).from(issues);
    expect(states.every((row) => row.status === "blocked")).toBe(true);
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.status, "active"))).toHaveLength(3);
  });

  it("P3: a refused wake changes nothing: the task stays blocked with its action, never orphaned", async () => {
    const f = await seedBlocked();
    const refused = vi.fn(async () => null as never);
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup: refused, probe: async () => "ready" });
    expect((await svc.reconcile()).restored).toBe(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action!.status).toBe("active");
    const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.issueId));
    expect(card!.status).toBe("pending");
  });

  it("P3: a run cancelled after the restart (agent paused) leaves a `todo` task that the stranded reconciler picks up", async () => {
    const f = await seedBlocked();
    const { svc } = svcWith("ready");
    expect((await svc.reconcile()).restored).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toMatchObject({ status: "resolved", outcome: "restored" });

    // the queued run is cancelled (the agent was paused), then the agent comes back
    const cancelledAt = new Date();
    const cancelledRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: cancelledRunId, companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", status: "cancelled",
      errorCode: "cancelled", error: "Cancelled due to agent pause", startedAt: cancelledAt, finishedAt: cancelledAt, createdAt: cancelledAt,
      // cancelled while queued: the provider never started
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId: f.issueId, wakeReason: "ai_connection_recovered" } });
    const retry = vi.fn(async () => ({ id: randomUUID() }) as never); // the stranded reconciler's bounded retry of the latest run
    const outcome = await recoveryService(db, { enqueueWakeup: wakeStub(), scheduleRecoveryRetry: retry, transientRetryBudgetSpent: () => false }).reconcileStrandedAssignedIssues();
    const [after] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(retry, JSON.stringify({ outcome, status: after?.status })).toHaveBeenCalledWith(cancelledRunId);
    expect(after!.status).not.toBe("blocked");
  });

  it("P3: nothing changes when the task is no longer blocked with the same assignee", async () => {
    const f = await seedBlocked();
    const { svc, enqueueWakeup } = svcWith("ready");
    const other = randomUUID();
    await db.insert(agents).values({ id: other, companyId: f.companyId, name: "Other", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const swapping = aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => {
      await db.update(issues).set({ assigneeAgentId: other }).where(eq(issues.id, f.issueId)); // reassigned during the check
      return "ready";
    } });
    expect((await swapping.reconcile()).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: other });
    expect(svc).toBeTruthy();
  });

  it("P3/P8: restored counts only when the action was really closed", async () => {
    const f = await seedBlocked();
    const enqueueWakeup = wakeStub();
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup, probe: async () => {
      await issueRecoveryActionService(db).resolveActiveForIssue({ companyId: f.companyId, sourceIssueId: f.issueId, status: "resolved", outcome: "restored" });
      return "ready";
    } });
    const result = await svc.reconcile();
    expect(result.restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("P4: a pass checks at most `checkLimit` tasks and the next pass goes on from there", async () => {
    for (let i = 0; i < 5; i += 1) await seedBlocked({ failedAt: new Date(Date.now() - 20_000) }); // still inside the first wait
    const probe = vi.fn(async () => "ready" as const);
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup: wakeStub(), probe });
    const first = await svc.reconcile({ checkLimit: 2 });
    expect(first.checked).toBe(2);
    const second = await svc.reconcile({ checkLimit: 2 });
    const third = await svc.reconcile({ checkLimit: 2 });
    expect(first.checked + second.checked + third.checked).toBe(5);
    const later = await svc.reconcile({ checkLimit: 2 });
    expect(later.checked).toBe(2); // wraps around
  });

  it("P4: the check and the wait come before the per-task guards: a waiting task costs no guard query", async () => {
    await seedBlocked({ failedAt: new Date(Date.now() - 20_000) });
    const { svc, enqueueWakeup } = svcWith("ready");
    const result = await svc.reconcile();
    expect(result).toMatchObject({ restored: 0, waiting: 1 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("P5: an error on one task is logged and counted, and the other tasks are still restored", async () => {
    const bad = await seedBlocked();
    await seedBlocked();
    const log = { info: vi.fn(), warn: vi.fn() };
    const enqueueWakeup = wakeStub();
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup, logger: log, probe: async ({ agent }) => {
      if (agent.id === bad.agentId) throw new Error("boom");
      return "ready";
    } });
    const result = await svc.reconcile();
    expect(result.restored).toBe(1);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ issueId: bad.issueId }), expect.any(String));
  });

  it("P7: a refused wake is not retried on every pass", async () => {
    await seedBlocked();
    const refused = vi.fn(async () => null as never);
    const svc = aiConnectionRecoveryService(db, { enqueueWakeup: refused, probe: async () => "ready" });
    await svc.reconcile();
    await svc.reconcile();
    await svc.reconcile();
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("P8: runs of other agents and cancelled runs do not break the series of failures", async () => {
    const f = await seedBlocked({ failedAt: new Date(Date.now() - 20 * 60_000) });
    const other = randomUUID();
    await db.insert(agents).values({ id: other, companyId: f.companyId, name: "Other", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const at = (min: number) => new Date(Date.now() - min * 60_000);
    const failed = (agentId: string, created: Date) => ({ id: randomUUID(), companyId: f.companyId, agentId, invocationSource: "automation", status: "failed",
      errorCode: "configuration_incomplete", startedAt: created, finishedAt: created, createdAt: created,
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } }, contextSnapshot: { issueId: f.issueId } });
    await db.insert(heartbeatRuns).values([
      failed(f.agentId, at(200)), failed(f.agentId, at(150)),
      { ...failed(other, at(100)) }, // another agent
      { ...failed(f.agentId, at(90)), status: "cancelled", errorCode: null, resultJson: {} }, // cancelled
    ]);
    await db.update(heartbeatRuns).set({ createdAt: new Date() }).where(eq(heartbeatRuns.id, f.runId));
    const { svc } = svcWith("ready");
    // 3 consecutive failures of the same agent: 30 minutes, 20 minutes have passed
    expect((await svc.reconcile()).restored).toBe(0);
    expect((await svc.reconcile({ now: new Date(Date.now() + 15 * 60_000) })).restored).toBe(1);
  });
});
