import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { escalationRecoveryService } from "../services/recovery/escalation-recovery.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const MIN = 60_000;
const RETRIED_RUN = "Paperclip retried this issue's run after it ended without finishing, but the bounded retry budget is spent and it still has no live execution path. Moving it to `blocked` so it is visible for intervention.";

describeEmbeddedPostgres("escalationRecoveryService · AGE-6911 gaps", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const now = new Date("2026-12-05T12:00:00Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-escalation-gaps-");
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

  /** A blocked task with a board action created `actionAgo` minutes ago and a block comment `commentAgo` minutes ago. */
  async function seed(opts: { comment: string | null; actionAgo?: number; commentAgo?: number; evidence?: (runId: string) => Record<string, unknown> }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const prefix = `EG${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Esc Gap Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle" as never, adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber: 1, identifier: `${prefix}-1` } as never);
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", status: "failed",
      contextSnapshot: { issueId }, finishedAt: new Date(now.getTime() - 300 * MIN) } as never);
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", ownerType: "board", previousOwnerAgentId: agentId,
      returnOwnerAgentId: agentId, cause: "stranded_assigned_issue", fingerprint: `s:${issueId}`,
      evidence: { previousStatus: "in_progress", latestRunId: runId, ...(opts.evidence?.(runId) ?? {}) },
      nextAction: "Board operator", wakePolicy: { type: "board_escalation" },
    });
    await db.update(issueRecoveryActions).set({ createdAt: new Date(now.getTime() - (opts.actionAgo ?? 120) * MIN) }).where(eq(issueRecoveryActions.id, action.id));
    if (opts.comment) {
      const at = new Date(now.getTime() - (opts.commentAgo ?? 60) * MIN);
      await db.insert(issueComments).values({ companyId, issueId, authorType: "system", body: opts.comment, createdAt: at, updatedAt: at } as never);
    }
    return { companyId, agentId, issueId, runId, actionId: action.id };
  }
  function build() {
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    return { enqueueWakeup, svc: escalationRecoveryService(db, { enqueueWakeup, budgetBlock: async () => null } as never) };
  }
  const issueStatus = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!.status;
  const actionRow = async (id: string) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id)))[0]!;

  it("E3b: a retried run with proof of no start restarts after the wait", async () => {
    const f = await seed({ comment: RETRIED_RUN, commentAgo: 11, evidence: () => ({}) });
    await db.update(heartbeatRuns).set({ resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } }).where(eq(heartbeatRuns.id, f.runId));
    const { svc, enqueueWakeup } = build();
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 1 });
    expect(enqueueWakeup).toHaveBeenCalledWith(f.agentId, expect.objectContaining({
      payload: expect.objectContaining({ escalationKind: "retried_run" }), idempotencyKey: `escalation_recovered:${f.issueId}:0` }));
    expect(await issueStatus(f.issueId)).toBe("todo");
  });

  it("E3b: a retried run without proof is never restarted here", async () => {
    const f = await seed({ comment: RETRIED_RUN, commentAgo: 600 });
    const { svc, enqueueWakeup } = build();
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await issueStatus(f.issueId)).toBe("blocked");
  });

  it("E4a: a successful run after the action closes it, restores the task and wakes the assignee at once", async () => {
    const f = await seed({ comment: "Unrelated block comment", commentAgo: 90, actionAgo: 90 });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", status: "succeeded",
      contextSnapshot: { issueId: f.issueId }, finishedAt: new Date(now.getTime() - 5 * MIN) } as never);
    const { svc, enqueueWakeup } = build();
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 1 });
    expect(enqueueWakeup).toHaveBeenCalledWith(f.agentId, expect.objectContaining({
      payload: expect.objectContaining({ escalationKind: "stale_after_success" }), idempotencyKey: `escalation_recovered:${f.issueId}:0` }));
    expect(await issueStatus(f.issueId)).toBe("todo");
    expect(await actionRow(f.actionId)).toMatchObject({ status: "resolved", outcome: "restored" });
    // E4c: nothing left to do on the second pass.
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 0, checked: 0 });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a run that failed", { status: "failed", finishedAt: new Date(now.getTime() - 5 * MIN) }],
    ["a run that succeeded before the action", { status: "succeeded", finishedAt: new Date(now.getTime() - 200 * MIN) }],
    ["a run of another agent", { status: "succeeded", finishedAt: new Date(now.getTime() - 5 * MIN), other: true }],
    ["a run still running", { status: "running", finishedAt: null }],
  ])("E4b: %s leaves the action alone", async (_name, run) => {
    const f = await seed({ comment: "Unrelated block comment", commentAgo: 90, actionAgo: 90 });
    const { other, ...values } = run as { other?: boolean; status: string; finishedAt: Date | null };
    let agentId = f.agentId;
    if (other) {
      agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId: f.companyId, name: "Other", role: "engineer", status: "idle" as never, adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    }
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, invocationSource: "automation", contextSnapshot: { issueId: f.issueId }, ...values } as never);
    const { svc, enqueueWakeup } = build();
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await issueStatus(f.issueId)).toBe("blocked");
  });

  it("E4a: a person who commented after the block keeps the task", async () => {
    const f = await seed({ comment: "Unrelated block comment", commentAgo: 90, actionAgo: 90 });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", status: "succeeded",
      contextSnapshot: { issueId: f.issueId }, finishedAt: new Date(now.getTime() - 5 * MIN) } as never);
    const at = new Date(now.getTime() - 30 * MIN);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorType: "user", authorUserId: "board-user", body: "Ci penso io", createdAt: at, updatedAt: at } as never);
    const { svc, enqueueWakeup } = build();
    expect(await svc.reconcile({ now, env: {} })).toMatchObject({ restored: 0 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });
});
