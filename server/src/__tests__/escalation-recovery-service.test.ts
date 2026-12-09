import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issueRelations, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { escalationRecoveryService, type EscalationKind } from "../services/recovery/escalation-recovery.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const MIN = 60_000;

const COMMENTS: Record<Exclude<EscalationKind, "disposition_exhausted">, string> = {
  assignee_not_invokable: "Paperclip cannot safely continue automatic recovery because the original assignee is not invokable. The source assignment is unchanged and the board must choose the next action.",
  retried_dispatch: "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, but it still has no live execution path. Moving it to `blocked` so it is visible for intervention.",
  retried_continuation: "Paperclip automatically retried continuation for this assigned `in_progress` issue and the retry made progress, but it still has no live execution path.",
};

describeEmbeddedPostgres("escalationRecoveryService", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const now = new Date("2026-12-02T12:00:00Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-escalation-recovery-");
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

  async function seed(opts: {
    kind?: EscalationKind; blockedAgo?: number; companyId?: string; agentId?: string; agentStatus?: string;
    cause?: string; ownerType?: "board" | "agent"; comment?: boolean; issueId?: string;
  } = {}) {
    const kind = opts.kind ?? "assignee_not_invokable";
    const companyId = opts.companyId ?? randomUUID();
    const agentId = opts.agentId ?? randomUUID();
    const issueId = opts.issueId ?? randomUUID();
    const prefix = `ES${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    if (!opts.companyId) await db.insert(companies).values({ id: companyId, name: "Esc Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    if (!opts.agentId) await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: (opts.agentStatus ?? "idle") as never, adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const issueNumber = (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length + 1;
    await db.insert(issues).values({ id: issueId, companyId, title: "Bloccato", status: "blocked", priority: "medium", assigneeAgentId: agentId, issueNumber, identifier: `${prefix}-${issueNumber}` });
    const cause = opts.cause ?? (kind === "disposition_exhausted" ? "deliberate_wait_without_target" : "stranded_assigned_issue");
    const action = await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: cause as never, ownerType: opts.ownerType ?? "board",
      returnOwnerAgentId: agentId, previousOwnerAgentId: agentId, cause: cause as never,
      fingerprint: `esc:${issueId}`, evidence: kind === "disposition_exhausted" ? { terminalReason: "owner_repair_failed" } : { previousStatus: "todo" },
      nextAction: "Board operator", wakePolicy: { type: "board_escalation" },
    });
    const blockedAt = new Date(now.getTime() - (opts.blockedAgo ?? 60 * MIN));
    if (opts.comment !== false) {
      await db.insert(issueComments).values({ companyId, issueId, authorType: "system",
        body: kind === "disposition_exhausted" ? "Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change." : COMMENTS[kind],
        createdAt: blockedAt, updatedAt: blockedAt } as never);
    }
    return { companyId, agentId, issueId, actionId: action.id };
  }
  async function priorWakes(f: { companyId: string; agentId: string; issueId: string }, n: number) {
    for (let i = 0; i < n; i++) {
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", reason: "escalation_recovered",
        status: "completed", payload: { issueId: f.issueId }, idempotencyKey: `escalation_recovered:${f.issueId}:${i}` } as never);
    }
  }
  function build(enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never), logger?: never, extra: Record<string, unknown> = {}) {
    return { enqueueWakeup, svc: escalationRecoveryService(db, { enqueueWakeup, logger, ...extra } as never) };
  }
  const issueStatus = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!.status;

  it("US1: an invokable assignee gets a wake, the task goes to todo, the action closes as restored", async () => {
    const f = await seed();
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, env: {} });
    expect(result).toMatchObject({ restored: 1 });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(f.agentId, expect.objectContaining({
      reason: "escalation_recovered", payload: expect.objectContaining({ issueId: f.issueId }),
      idempotencyKey: `escalation_recovered:${f.issueId}:0`,
    }));
    expect(await issueStatus(f.issueId)).toBe("todo");
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toMatchObject({ status: "resolved", outcome: "restored" });
    const systemComments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    expect(systemComments).toHaveLength(2);
  });

  it.each(["paused", "terminated", "pending_approval"] as const)("US1: a %s assignee is not woken and nothing is written", async (agentStatus) => {
    const f = await seed({ agentStatus });
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, env: {} });
    expect(result.restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(await issueStatus(f.issueId)).toBe("blocked");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(1);
  });

  it.each([
    ["assignee_not_invokable", 5], ["retried_dispatch", 10], ["retried_continuation", 10], ["disposition_exhausted", 30],
  ] as const)("US2: %s waits %i minutes after the block comment", async (kind, minutes) => {
    const early = await seed({ kind, blockedAgo: (minutes - 1) * MIN });
    const a = build();
    expect((await a.svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(a.enqueueWakeup).not.toHaveBeenCalled();
    expect(await issueStatus(early.issueId)).toBe("blocked");
    await db.delete(issueRecoveryActions); await db.delete(issueComments); await db.delete(issues); await db.delete(agents); await db.delete(companies);
    const due = await seed({ kind, blockedAgo: (minutes + 1) * MIN });
    const b = build();
    expect((await b.svc.reconcile({ now, env: {} })).restored).toBe(1);
    expect(b.enqueueWakeup).toHaveBeenCalledWith(due.agentId, expect.anything());
  });

  it("US2: the second restart waits 30 minutes and its idempotency key carries the attempt number", async () => {
    const f = await seed({ kind: "retried_dispatch", blockedAgo: 20 * MIN });
    await priorWakes(f, 1);
    const early = build();
    expect((await early.svc.reconcile({ now, env: {} })).restored).toBe(0);
    await db.update(issueComments).set({ createdAt: new Date(now.getTime() - 31 * MIN) }).where(eq(issueComments.issueId, f.issueId));
    const due = build();
    expect((await due.svc.reconcile({ now, env: {} })).restored).toBe(1);
    expect(due.enqueueWakeup).toHaveBeenCalledWith(f.agentId, expect.objectContaining({ idempotencyKey: `escalation_recovered:${f.issueId}:1` }));
  });

  it.each([["retried_dispatch", 3], ["assignee_not_invokable", 3], ["disposition_exhausted", 2]] as const)(
    "US2: %s stays with the operator after %i restarts, with one closing comment", async (kind, tries) => {
      const f = await seed({ kind, blockedAgo: 600 * MIN });
      await priorWakes(f, tries);
      const { svc, enqueueWakeup } = build();
      const first = await svc.reconcile({ now, env: {} });
      expect(first).toMatchObject({ restored: 0, exhausted: 1 });
      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect(await issueStatus(f.issueId)).toBe("blocked");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
      expect(comments).toHaveLength(2);
      expect(comments[1]!.body).toContain(`${tries}`);
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect(action!.status).toBe("active");
      expect((action!.evidence as Record<string, unknown>).autoRecoveryExhausted).toBe(true);
      const second = await svc.reconcile({ now, env: {} });
      expect(second.exhausted).toBe(0);
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(2);
    });

  it("US2: after the cap the exhausted mark is set once, and a task whose action was resolved by hand is no longer looked at", async () => {
    const f = await seed({ kind: "retried_dispatch", blockedAgo: 600 * MIN });
    await priorWakes(f, 3);
    const { svc } = build();
    await svc.reconcile({ now, env: {} });
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect((action!.evidence as Record<string, unknown>).autoRecoveryExhausted).toBe(true);
    // the operator retries by hand and the task is blocked again with a new action
    await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, f.actionId));
    expect((await svc.reconcile({ now, env: {} })).checked).toBe(0);
  });

  it("US3: at most `limit` restarts per pass and one per agent", async () => {
    const first = await seed();
    const second = await seed({ companyId: first.companyId, agentId: first.agentId });
    const others = [await seed(), await seed(), await seed()];
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, env: {}, limit: 2 });
    expect(result.restored).toBe(2);
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    const agentsWoken = enqueueWakeup.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(new Set(agentsWoken).size).toBe(2);
    const all = await svc.reconcile({ now, env: {}, limit: 10 });
    expect(all.restored).toBeGreaterThanOrEqual(2);
    expect(second.issueId).toBeTruthy(); expect(others).toHaveLength(3);
  });

  it("US3: one task per agent per pass even with several blocked tasks", async () => {
    const a = await seed();
    await seed({ companyId: a.companyId, agentId: a.agentId });
    await seed({ companyId: a.companyId, agentId: a.agentId });
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
  });

  it("US3: the cursor carries a pass that stops at the check limit on to the next pass", async () => {
    for (let i = 0; i < 4; i++) await seed();
    const { svc } = build();
    const seen = new Set<string>();
    for (let pass = 0; pass < 4; pass++) {
      const r = await svc.reconcile({ now, env: {}, checkLimit: 1, limit: 1 });
      r.issueIds.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(4);
  });

  it("keeps company scans and the global scan on separate cursors", async () => {
    const a = await seed({ issueId: "ffffffff-ffff-4fff-8fff-ffffffffffff", blockedAgo: 0 });
    const b = await seed({ issueId: "00000000-0000-4000-8000-000000000001", blockedAgo: 0 });
    const { svc } = build();

    expect((await svc.reconcile({ now, env: {}, companyId: a.companyId, checkLimit: 1 })).checked).toBe(1);
    expect((await svc.reconcile({ now, env: {}, companyId: b.companyId, checkLimit: 1 })).checked).toBe(1);
    expect((await svc.reconcile({ now, env: {}, checkLimit: 1 })).checked).toBe(1);
  });

  it("US3: dry run counts per kind, agent and adapter without waking anyone", async () => {
    const f = await seed({ kind: "retried_dispatch" });
    await seed({ kind: "assignee_not_invokable" });
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, env: { PAPERCLIP_ESCALATION_RECOVERY_DRY_RUN: "1" } });
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(result.restored).toBe(0);
    expect(result.dryRun?.ready).toBe(2);
    expect(result.dryRun?.byKind).toEqual({ retried_dispatch: 1, assignee_not_invokable: 1 });
    expect(result.dryRun?.byAgent[0]).toMatchObject({ adapterType: "claude_local", ready: 1 });
    expect(await issueStatus(f.issueId)).toBe("blocked");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(1);
  });

  it("US3: a refused wake changes nothing and is not asked again for 10 minutes", async () => {
    const f = await seed();
    const enqueueWakeup = vi.fn(async () => null as never);
    const { svc } = build(enqueueWakeup);
    await svc.reconcile({ now, env: {} });
    await svc.reconcile({ now: new Date(now.getTime() + 5 * MIN), env: {} });
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    await svc.reconcile({ now: new Date(now.getTime() + 11 * MIN), env: {} });
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(await issueStatus(f.issueId)).toBe("blocked");
  });

  it("US3: an error on one task does not stop the others, and two passes make one wake", async () => {
    const a = await seed();
    const b = await seed();
    let calls = 0;
    const enqueueWakeup = vi.fn(async (agentId: string) => { calls += 1; if (agentId === a.agentId) throw new Error("boom"); return { id: randomUUID() } as never; });
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { svc } = build(enqueueWakeup as never, logger as never);
    const r = await svc.reconcile({ now, env: {} });
    expect(r.restored).toBe(1);
    expect(await issueStatus(b.issueId)).toBe("todo");
    expect(await issueStatus(a.issueId)).toBe("blocked");
    await svc.reconcile({ now, env: {} });
    expect(calls).toBe(2);
  });

  it("US4: guards keep the task blocked", async () => {
    const blockedByOpen = await seed();
    const blocker = randomUUID();
    await db.insert(issues).values({ id: blocker, companyId: blockedByOpen.companyId, title: "B", status: "todo", priority: "medium", issueNumber: 99, identifier: "ESX-99" });
    await db.insert(issueRelations).values({ companyId: blockedByOpen.companyId, issueId: blocker, relatedIssueId: blockedByOpen.issueId, type: "blocks" } as never);
    const pending = await seed();
    await db.insert(issueThreadInteractions).values({ companyId: pending.companyId, issueId: pending.issueId, kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee", payload: {} } as never);
    const queuedWake = await seed();
    await db.insert(agentWakeupRequests).values({ companyId: queuedWake.companyId, agentId: queuedWake.agentId, source: "automation", reason: "x", status: "queued", payload: { issueId: queuedWake.issueId } } as never);
    const activeRun = await seed();
    await db.insert(heartbeatRuns).values({ companyId: activeRun.companyId, agentId: activeRun.agentId, invocationSource: "automation", status: "running", contextSnapshot: { issueId: activeRun.issueId } } as never);
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("US4: other causes, agent-owned actions, unknown comments and tasks without an action are left alone", async () => {
    await seed({ cause: "configuration_incomplete" });
    await seed({ kind: "disposition_exhausted", ownerType: "agent" });
    await seed({ comment: false });
    const noAction = await seed();
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, noAction.issueId));
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  // ---- Revisione Opus 2/12 ----

  it("R1: a comment by a person after the block comment keeps the task blocked; an older one does not", async () => {
    const newer = await seed();
    await db.insert(issueComments).values({ companyId: newer.companyId, issueId: newer.issueId, authorUserId: "user-1", body: "Lascia stare, ci penso io",
      createdAt: new Date(now.getTime() - 10 * MIN), updatedAt: now } as never);
    const older = await seed();
    await db.insert(issueComments).values({ companyId: older.companyId, issueId: older.issueId, authorUserId: "user-1", body: "Vecchio commento",
      createdAt: new Date(now.getTime() - 120 * MIN), updatedAt: now } as never);
    const { svc, enqueueWakeup } = build();
    const result = await svc.reconcile({ now, env: {} });
    expect(result.restored).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(older.agentId, expect.anything());
    expect(await issueStatus(newer.issueId)).toBe("blocked");
  });

  it("R2: an execution blocker (a reconciliation hold on a resolved action) keeps the task blocked", async () => {
    const f = await seed();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId, kind: "uncertain_provider_action", cause: "uncertain_provider_action",
      status: "resolved", ownerType: "board", fingerprint: `other:${f.issueId}`, evidence: { automaticRecovery: { replay: "blocked" } }, nextAction: "Reconcile", wakePolicy: { type: "board_escalation" } } as never);
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("R2: an inactive company keeps the task blocked", async () => {
    const f = await seed();
    await db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.companyId));
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("R2: an exceeded budget keeps the task blocked and is asked with the company, agent and project of the task", async () => {
    const f = await seed();
    const budgetBlock = vi.fn(async () => ({ scopeType: "agent", scopeId: f.agentId, reason: "over budget" }));
    const { svc, enqueueWakeup } = build(undefined, undefined, { budgetBlock });
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect(budgetBlock).toHaveBeenCalledWith(f.companyId, f.agentId, expect.objectContaining({ issueId: f.issueId }));
  });

  it("R2: refused wakes count as attempts, so the task is not retried for ever", async () => {
    const f = await seed({ kind: "retried_dispatch", blockedAgo: 600 * MIN });
    const enqueueWakeup = vi.fn(async () => null as never);
    const { svc } = build(enqueueWakeup);
    for (let pass = 0; pass < 6; pass++) await svc.reconcile({ now: new Date(now.getTime() + pass * 11 * MIN), env: {} });
    expect(enqueueWakeup).toHaveBeenCalledTimes(3);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    expect(comments.filter((c) => c.body.startsWith("Paperclip stopped restarting"))).toHaveLength(1);
    expect(await issueStatus(f.issueId)).toBe("blocked");
  });

  it("R5: the exhausted mark is written before the closing comment, so a failing comment is not repeated", async () => {
    const f = await seed({ kind: "retried_dispatch", blockedAgo: 600 * MIN });
    await priorWakes(f, 3);
    await db.execute(sql`create or replace function esc_fail_closing() returns trigger as $$ begin
      if new.body like 'Paperclip stopped restarting%' then raise exception 'comment failed'; end if; return new; end $$ language plpgsql`);
    await db.execute(sql`create trigger esc_fail_closing_t before insert on issue_comments for each row execute function esc_fail_closing()`);
    try {
      const { svc } = build();
      await svc.reconcile({ now, env: {} });
      const second = await svc.reconcile({ now, env: {} });
      const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
      expect((action!.evidence as Record<string, unknown>).autoRecoveryExhausted).toBe(true);
      expect(second.exhausted).toBe(0);
    } finally {
      await db.execute(sql`drop trigger esc_fail_closing_t on issue_comments`);
    }
  });

  it("R6: the dry run checks no more tasks than a normal pass", async () => {
    for (let i = 0; i < 3; i++) await seed();
    const { svc } = build();
    const result = await svc.reconcile({ now, env: {}, dryRun: true, checkLimit: 2 });
    expect(result.checked).toBe(2);
  });

  it("R7: a pass that stops at the restart limit does not skip the tasks left over", async () => {
    for (let i = 0; i < 3; i++) await seed();
    const { svc } = build();
    const seen = new Set<string>();
    for (let pass = 0; pass < 3; pass++) {
      const r = await svc.reconcile({ now, env: {}, checkLimit: 3, limit: 1 });
      r.issueIds.forEach((id) => seen.add(id));
    }
    expect(seen.size).toBe(3);
  });

  it("R8: expired refusals are forgotten", async () => {
    await seed();
    const enqueueWakeup = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: randomUUID() });
    const { svc } = build(enqueueWakeup as never);
    expect((await svc.reconcile({ now, env: {} })).refusedTracked).toBe(1);
    expect((await svc.reconcile({ now: new Date(now.getTime() + 11 * MIN), env: {} })).refusedTracked).toBe(0);
  });

  it("L1: by default a pass restarts at most 2 tasks", async () => {
    for (let i = 0; i < 4; i++) await seed();
    const { svc } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(2);
  });

  it("L2: no restart while the company already has too many active runs, checked before each restart", async () => {
    const first = await seed();
    const second = await seed({ companyId: first.companyId });
    const third = await seed({ companyId: first.companyId });
    const enqueueWakeup = vi.fn(async (agentId: string) => {
      await db.insert(heartbeatRuns).values({ companyId: first.companyId, agentId, invocationSource: "automation", status: "running", contextSnapshot: {} } as never);
      return { id: randomUUID() } as never;
    });
    const { svc } = build(enqueueWakeup as never);
    const result = await svc.reconcile({ now, env: { PAPERCLIP_ESCALATION_RECOVERY_MAX_RUNNING: "2", PAPERCLIP_ESCALATION_RECOVERY_MAX_PER_PASS: "10" } });
    expect(result.restored).toBe(2);
    expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    expect(second.issueId && third.issueId).toBeTruthy();
    const again = await svc.reconcile({ now, env: { PAPERCLIP_ESCALATION_RECOVERY_MAX_RUNNING: "2" } });
    expect(again.restored).toBe(0);
  });

  it("L3: an agent that the AI-connection reconciler just woke is not woken again", async () => {
    const f = await seed();
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation", reason: "ai_connection_recovered",
      status: "completed", payload: { issueId: randomUUID() }, idempotencyKey: `ai_connection_recovered:${randomUUID()}:x`, createdAt: new Date(now.getTime() - 30_000) } as never);
    const { svc, enqueueWakeup } = build();
    expect((await svc.reconcile({ now, env: {} })).restored).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });
});
