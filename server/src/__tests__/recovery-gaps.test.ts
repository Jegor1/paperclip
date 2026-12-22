import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { escalationRecoveryService } from "../services/recovery/escalation-recovery.js";
import { listExecutionHolds, providerNeverStarted, recoveryGapsService } from "../services/recovery/recovery-gaps.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const MIN = 60_000;

const RETRY_BUDGET_COMMENT = "Paperclip retried this issue's run after it ended without finishing, but the bounded retry budget is spent and it still has no live execution path. Moving it to `blocked` so it is visible for intervention.";
const NOT_STARTED = { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };

describe("providerNeverStarted", () => {
  it("accepts only the two explicit flags on a terminal run", () => {
    expect(providerNeverStarted({ status: "failed", resultJson: NOT_STARTED, usageJson: null })).toBe(true);
    expect(providerNeverStarted({ status: "cancelled", resultJson: null, usageJson: { accountingProviderWorkStarted: false } })).toBe(true);
    expect(providerNeverStarted({ status: "running", resultJson: NOT_STARTED, usageJson: null })).toBe(false);
    expect(providerNeverStarted({ status: "failed", resultJson: { executionRecovery: { providerWorkStarted: true } }, usageJson: null })).toBe(false);
    expect(providerNeverStarted({ status: "failed", resultJson: null, usageJson: null })).toBe(false);
    expect(providerNeverStarted(null)).toBe(false);
  });

  it("AGE-10350: a cancelled or failed run that never got a start time nor a process is proof of no start", () => {
    expect(providerNeverStarted({ status: "cancelled", resultJson: null, usageJson: null, startedAt: null, processPid: null })).toBe(true);
    expect(providerNeverStarted({ status: "failed", resultJson: null, usageJson: null, startedAt: null, processPid: null })).toBe(true);
    expect(providerNeverStarted({ status: "failed", resultJson: null, usageJson: null, startedAt: new Date(), processPid: null })).toBe(false);
    expect(providerNeverStarted({ status: "cancelled", resultJson: null, usageJson: null, startedAt: null, processPid: 4242 })).toBe(false);
    expect(providerNeverStarted({ status: "timed_out", resultJson: null, usageJson: null, startedAt: null, processPid: null })).toBe(false);
    expect(providerNeverStarted({ status: "queued", resultJson: null, usageJson: null, startedAt: null, processPid: null })).toBe(false);
  });
});

describeEmbeddedPostgres("recoveryGapsService", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const now = new Date("2026-12-05T12:00:00Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-gaps-");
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

  async function seedTeam(opts: { withManager?: boolean } = {}) {
    const companyId = randomUUID();
    const prefix = `GP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Gap Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    const managerId = randomUUID();
    const workerId = randomUUID();
    const base = { companyId, status: "idle" as never, adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} };
    if (opts.withManager !== false) await db.insert(agents).values({ ...base, id: managerId, name: "Manager", role: "cto" });
    await db.insert(agents).values({ ...base, id: workerId, name: "Worker", role: "engineer", reportsTo: opts.withManager === false ? null : managerId });
    return { companyId, managerId: opts.withManager === false ? null : managerId, workerId, prefix, count: 0 };
  }
  type Team = Awaited<ReturnType<typeof seedTeam>>;

  async function seedIssue(team: Team, status = "blocked") {
    const issueId = randomUUID();
    team.count += 1;
    await db.insert(issues).values({ id: issueId, companyId: team.companyId, title: "Fermo", status, priority: "medium",
      assigneeAgentId: team.workerId, issueNumber: team.count, identifier: `${team.prefix}-${team.count}` } as never);
    return issueId;
  }
  async function seedRun(team: Team, issueId: string, extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId: team.companyId, agentId: team.workerId, invocationSource: "automation",
      status: "failed", contextSnapshot: { issueId }, startedAt: new Date(now.getTime() - 4 * 60 * MIN),
      finishedAt: new Date(now.getTime() - 3 * 60 * MIN), ...extra } as never);
    return id;
  }
  async function comment(team: Team, issueId: string, body: string, agoMin: number, author: "system" | "user" = "system") {
    const at = new Date(now.getTime() - agoMin * MIN);
    await db.insert(issueComments).values({ companyId: team.companyId, issueId, authorType: author,
      ...(author === "user" ? { authorUserId: "board-user" } : {}), body, createdAt: at, updatedAt: at } as never);
  }
  /** AGE-5208: the hold is resolved but still blocks replay. */
  async function seedHiddenHold(team: Team, issueId: string, runId: string) {
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId: team.companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", ownerType: "board",
      previousOwnerAgentId: team.workerId, returnOwnerAgentId: team.workerId, cause: "legacy_execution_requires_reconciliation",
      fingerprint: `hold:${issueId}`, evidence: { runId, automaticRecovery: { replay: "blocked" } },
      nextAction: "Board operator: inspect the run.", wakePolicy: { type: "board_escalation" },
    });
    await db.update(issueRecoveryActions).set({ status: "resolved", outcome: "blocked", resolvedAt: now }).where(eq(issueRecoveryActions.id, action.id));
    return action.id;
  }
  async function seedBoardAction(team: Team, issueId: string, evidence: Record<string, unknown> = {}) {
    return (await issueRecoveryActionService(db).upsertSourceScoped({
      companyId: team.companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", ownerType: "board",
      previousOwnerAgentId: team.workerId, returnOwnerAgentId: team.workerId, cause: "stranded_assigned_issue",
      fingerprint: `stranded:${issueId}`, evidence: { previousStatus: "in_progress", ...evidence },
      nextAction: "Board operator", wakePolicy: { type: "board_escalation" },
    })).id;
  }
  function build(team?: Team) {
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    void team;
    return { enqueueWakeup, svc: recoveryGapsService(db, { enqueueWakeup } as never) };
  }
  const actionRow = async (id: string) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id)))[0]!;
  const comments = (issueId: string) => db.select().from(issueComments).where(eq(issueComments.issueId, issueId));

  describe("case 1 (AGE-5208): a hold that blocks the task but is not listed", () => {
    it("E1a: listExecutionHolds returns the resolved hold with replay blocked", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId));
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toMatchObject({ recoveryActionId: holdId });
      const holds = await listExecutionHolds(db, team.companyId, issueId);
      expect(holds.map((hold) => hold.id)).toEqual([holdId]);
    });

    it.each([
      ["executionRecovery.providerWorkStarted", { resultJson: NOT_STARTED }],
      ["accountingProviderWorkStarted", { usageJson: { accountingProviderWorkStarted: false } }],
    ])("E1b: proof of no start (%s) releases the hold without waking anybody", async (_name, runExtra) => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId, runExtra));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ released: 1, escalated: 0 });
      const hold = await actionRow(holdId);
      expect(hold).toMatchObject({ status: "resolved", outcome: "false_positive" });
      expect(hold.evidence).toMatchObject({ automaticRecovery: { replay: "allowed" }, gapRelease: { proof: expect.any(String) } });
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toBeNull();
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ released: 0, escalated: 0 });
    });

    it("E1b: a run that is still running is no proof", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId, { status: "running", resultJson: NOT_STARTED }));
      const { svc } = build();
      expect((await svc.reconcile({ now, env: {} })).released).toBe(0);
      expect((await actionRow(holdId)).evidence).toMatchObject({ automaticRecovery: { replay: "blocked" } });
    });

    it("E1c: no proof sends the hold to the manager once and never replays it", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId, { status: "failed", errorCode: "orphaned_running_run" }));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ released: 0, escalated: 1 });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(enqueueWakeup).toHaveBeenCalledWith(team.managerId, expect.objectContaining({
        reason: "recovery_gap_escalated", idempotencyKey: `recovery_gap:${holdId}`,
        payload: expect.objectContaining({ issueId, recoveryActionId: holdId }),
      }));
      const hold = await actionRow(holdId);
      expect(hold.evidence).toMatchObject({ automaticRecovery: { replay: "blocked" }, gapEscalation: { to: team.managerId } });
      expect(await getExecutionBlocker(db, team.companyId, issueId)).not.toBeNull();
      expect(await comments(issueId)).toHaveLength(1);
      // Second pass: nothing written, nothing woken.
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ escalated: 0 });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(await comments(issueId)).toHaveLength(1);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("todo");
    });

    it("E1c: without an invokable manager the hold stays listed, with a note and no wake", async () => {
      const team = await seedTeam({ withManager: false });
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ escalated: 1 });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect((await actionRow(holdId)).evidence).toMatchObject({ gapEscalation: { to: null } });
      expect(await comments(issueId)).toHaveLength(1);
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ escalated: 0 });
      expect(await comments(issueId)).toHaveLength(1);
    });

    it("AGE-10350: a closed hold on a run that never started stops blocking, even after the gap escalation", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const runId = await seedRun(team, issueId, { status: "cancelled", startedAt: null, processPid: null });
      const holdId = await seedHiddenHold(team, issueId, runId);
      await db.update(issueRecoveryActions).set({
        evidence: { runId, automaticRecovery: { replay: "blocked" }, gapEscalation: { to: team.managerId, at: now.toISOString() } },
      }).where(eq(issueRecoveryActions.id, holdId));
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toBeNull();
      expect(await listExecutionHolds(db, team.companyId, issueId)).toEqual([]);
    });

    it("AGE-10350: lane 1 releases a hold whose run never started (no start time, no process)", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId, { status: "cancelled", startedAt: null }));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ released: 1, escalated: 0 });
      expect((await actionRow(holdId)).evidence).toMatchObject({ automaticRecovery: { replay: "allowed" } });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    });

    it("AGE-10350: a closed hold of another agent's run does not block the new assignee", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const holdId = await seedHiddenHold(team, issueId, await seedRun(team, issueId));
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toMatchObject({ recoveryActionId: holdId });
      await db.update(issues).set({ assigneeAgentId: team.managerId }).where(eq(issues.id, issueId));
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toBeNull();
    });

    it("AGE-10350: an open recovery action still blocks after a reassignment", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "todo");
      const runId = await seedRun(team, issueId);
      const holdId = await seedHiddenHold(team, issueId, runId);
      await db.update(issueRecoveryActions).set({ status: "active", resolvedAt: null }).where(eq(issueRecoveryActions.id, holdId));
      await db.update(issues).set({ assigneeAgentId: team.managerId }).where(eq(issues.id, issueId));
      expect(await getExecutionBlocker(db, team.companyId, issueId)).toMatchObject({ recoveryActionId: holdId });
    });

    it("a done task is left alone", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team, "done");
      await seedHiddenHold(team, issueId, await seedRun(team, issueId));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ released: 0, escalated: 0 });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    });
  });

  describe("case 2 (AGE-6763): blocked by the retry budget with no recovery action", () => {
    it("E2a/E2b: the manager gets an action, a wake and no automatic path; the second pass does nothing", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team);
      const runId = await seedRun(team, issueId, { status: "failed", errorCode: "orphaned_running_run" });
      await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ owned: 1 });
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(action).toMatchObject({ status: "active", ownerType: "agent", ownerAgentId: team.managerId, returnOwnerAgentId: team.workerId });
      expect(action!.wakePolicy).toMatchObject({ type: "gap_owner" });
      expect(action!.evidence).toMatchObject({ latestRunId: runId, outcomeUncertain: true });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(enqueueWakeup).toHaveBeenCalledWith(team.managerId, expect.objectContaining({ reason: "recovery_gap_owner",
        idempotencyKey: expect.stringContaining(`recovery_gap_owner:${issueId}:`) }));
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("blocked");
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ owned: 0 });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toHaveLength(1);
    });

    it("E2a: a run that provably never started is not marked uncertain", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team);
      await seedRun(team, issueId, { resultJson: NOT_STARTED });
      await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
      const { svc } = build();
      await svc.reconcile({ now, env: {} });
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(action!.evidence).toMatchObject({ outcomeUncertain: false });
    });

    it("E2a: without a manager the action is owned by the board and nobody is woken", async () => {
      const team = await seedTeam({ withManager: false });
      const issueId = await seedIssue(team);
      await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ owned: 1 });
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(action).toMatchObject({ status: "active", ownerType: "board" });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    });

    it.each([
      ["an open blocker", async (team: Team, issueId: string) => {
        const blocker = await seedIssue(team, "todo");
        await db.insert(issueRelations).values({ companyId: team.companyId, issueId: blocker, relatedIssueId: issueId, type: "blocks" } as never);
      }],
      ["a person comment after the block", async (team: Team, issueId: string) => { await comment(team, issueId, "Ci penso io", 5, "user"); }],
      ["an active recovery action", async (team: Team, issueId: string) => { await seedBoardAction(team, issueId); }],
      ["a block comment of another kind", async (team: Team, issueId: string) => {
        await db.delete(issueComments).where(eq(issueComments.issueId, issueId));
        await comment(team, issueId, "In attesa del cliente.", 20);
      }],
    ])("E2c: %s leaves the task alone", async (_name, arrange) => {
      const team = await seedTeam();
      const issueId = await seedIssue(team);
      await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
      await arrange(team, issueId);
      const before = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ owned: 0 });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toHaveLength(before.length);
    });
  });

  describe("case 3 (AGE-4086): a board action whose block comment is not recognised", () => {
    it("E3c: after 30 minutes the action passes to the manager and escalation recovery no longer restarts it", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team);
      await seedRun(team, issueId, { status: "failed", errorCode: "orphaned_running_run" });
      await comment(team, issueId, "A block comment that no prefix list knows about.", 31);
      const actionId = await seedBoardAction(team, issueId);
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ reowned: 1 });
      const action = await actionRow(actionId);
      expect(action).toMatchObject({ status: "active", ownerType: "agent", ownerAgentId: team.managerId,
        previousOwnerAgentId: team.workerId, returnOwnerAgentId: team.workerId });
      expect(action.evidence).toMatchObject({ gapEscalation: { to: team.managerId } });
      expect(enqueueWakeup).toHaveBeenCalledWith(team.managerId, expect.objectContaining({ reason: "recovery_gap_escalated", idempotencyKey: `recovery_gap:${actionId}` }));
      expect(await comments(issueId)).toHaveLength(2);
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ reowned: 0 });
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);
      const wake = vi.fn(async () => ({ id: randomUUID() }) as never);
      const later = new Date(now.getTime() + 600 * MIN);
      expect(await escalationRecoveryService(db, { enqueueWakeup: wake, budgetBlock: async () => null } as never).reconcile({ now: later, env: {} })).toMatchObject({ restored: 0 });
      expect(wake).not.toHaveBeenCalled();
    });

    it("E3c: before 30 minutes, or with a person comment, nothing changes", async () => {
      const young = await seedTeam();
      const youngIssue = await seedIssue(young);
      await comment(young, youngIssue, "Unknown block comment.", 29);
      const youngAction = await seedBoardAction(young, youngIssue);
      const touched = await seedTeam();
      const touchedIssue = await seedIssue(touched);
      await comment(touched, touchedIssue, "Unknown block comment.", 90);
      await comment(touched, touchedIssue, "Lo guardo io", 60, "user");
      const touchedAction = await seedBoardAction(touched, touchedIssue);
      const { svc, enqueueWakeup } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ reowned: 0 });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect((await actionRow(youngAction)).ownerType).toBe("board");
      expect((await actionRow(touchedAction)).ownerType).toBe("board");
    });

    it("E3b: a retried_run action without proof of no start goes to the manager; with proof it is left to escalation recovery", async () => {
      const unproven = await seedTeam();
      const unprovenIssue = await seedIssue(unproven);
      const unprovenRun = await seedRun(unproven, unprovenIssue, { status: "failed" });
      await comment(unproven, unprovenIssue, RETRY_BUDGET_COMMENT, 31);
      const unprovenAction = await seedBoardAction(unproven, unprovenIssue, { latestRunId: unprovenRun });
      const proven = await seedTeam();
      const provenIssue = await seedIssue(proven);
      const provenRun = await seedRun(proven, provenIssue, { resultJson: NOT_STARTED });
      await comment(proven, provenIssue, RETRY_BUDGET_COMMENT, 31);
      const provenAction = await seedBoardAction(proven, provenIssue, { latestRunId: provenRun });
      const { svc } = build();
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ reowned: 1 });
      expect((await actionRow(unprovenAction)).ownerType).toBe("agent");
      expect((await actionRow(provenAction)).ownerType).toBe("board");
    });
  });

  describe("cleanup", () => {
    it("closes a gap-owned action when its task is done", async () => {
      const team = await seedTeam();
      const issueId = await seedIssue(team);
      await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
      const { svc } = build();
      await svc.reconcile({ now, env: {} });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      expect(await svc.reconcile({ now, env: {} })).toMatchObject({ closed: 1 });
      const [action] = await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, issueId)));
      expect(action).toMatchObject({ status: "resolved" });
    });
  });

  it("dry run counts and writes nothing", async () => {
    const team = await seedTeam();
    const issueId = await seedIssue(team);
    await comment(team, issueId, RETRY_BUDGET_COMMENT, 20);
    const hiddenIssue = await seedIssue(team, "todo");
    const holdId = await seedHiddenHold(team, hiddenIssue, await seedRun(team, hiddenIssue, { resultJson: NOT_STARTED }));
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, dryRun: true, env: {} });
    expect(result).toMatchObject({ released: 1, owned: 1 });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))).toHaveLength(0);
    expect((await actionRow(holdId)).evidence).toMatchObject({ automaticRecovery: { replay: "blocked" } });
  });
});
