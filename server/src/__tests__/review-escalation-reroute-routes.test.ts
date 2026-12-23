import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const PERMISSION = "issue:reroute_escalated_review";
const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("escalated review reroute", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-review-reroute-");
    db = createDb(temporary.connectionString, { maxConnections: 6 });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  type Actor = Record<string, unknown>;

  async function fixture(opts: { grantScope?: Record<string, unknown> | null; grantTo?: "director" | "cto" | "none" } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Reroute", issuePrefix: `R${companyId.slice(0, 6)}` });
    const humanId = `human-${companyId.slice(0, 8)}`;
    const ownerId = `owner-${companyId.slice(0, 8)}`;
    const adminId = `admin-${companyId.slice(0, 8)}`;
    const viewerId = `viewer-${companyId.slice(0, 8)}`;
    const operatorId = `operator-${companyId.slice(0, 8)}`;
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: humanId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: adminId, status: "active", membershipRole: "admin" },
      { companyId, principalType: "user", principalId: viewerId, status: "active", membershipRole: "viewer" },
      { companyId, principalType: "user", principalId: operatorId, status: "active", membershipRole: "operator" },
    ]);
    const mk = async (name: string, reportsTo: string | null, status = "idle") => {
      const [row] = await db.insert(agents).values({ companyId, name, role: "general", adapterType: "process", status, reportsTo }).returning();
      await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: row!.id, status: "active", membershipRole: "member" });
      return row!;
    };
    const director = await mk("Direzione", null);
    const cto = await mk("CTO", director.id);
    const lead = await mk("Lead", director.id);
    const qa = await mk("QA 2", director.id);
    const outsider = await mk("Altro manager", null);
    const pausedReviewer = await mk("Reviewer in pausa", director.id, "paused");

    const policy = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: cto.id }, { type: "agent", agentId: pausedReviewer.id }] },
        { type: "approval", participants: [{ type: "agent", agentId: qa.id }] },
      ],
    })!;
    const review = policy.stages[0]!;
    const lastDecisionId = randomUUID();
    const reviewRequest = { instructions: "Verifica PR #28 @ c710901ee953" };
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Review escalated",
      status: "in_review",
      assigneeUserId: humanId,
      responsibleUserId: humanId,
      createdByUserId: humanId,
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState: {
        status: "pending",
        currentStageId: review.id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "user", userId: humanId, agentId: null },
        returnAssignee: { type: "agent", agentId: lead.id, userId: null },
        reviewRequest,
        completedStageIds: [],
        lastDecisionId,
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 4,
      },
    }).returning();

    const grantTo = opts.grantTo ?? "director";
    if (grantTo !== "none") {
      await db.insert(principalPermissionGrants).values({
        companyId,
        principalType: "agent",
        principalId: grantTo === "director" ? director.id : cto.id,
        permissionKey: PERMISSION,
        scope: opts.grantScope === undefined ? { issueIds: [issue!.id] } : opts.grantScope,
        grantedByUserId: humanId,
      });
    }

    const wakes: Array<{ agentId: string; options: any }> = [];
    const appFor = (actor: Actor) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = actor as any; next(); });
      app.use("/api", issueRoutes(db, {} as any, {
        reviewEscalationRerouteEnqueueWakeup: async (agentId: string, options: any) => {
          wakes.push({ agentId, options });
          return null as any;
        },
      }));
      app.use(errorHandler);
      return app;
    };
    const agentActor = (agentId: string): Actor => ({ type: "agent", agentId, companyId, runId: null, source: "agent_key" });
    const boardActor = (userId: string): Actor => ({ type: "board", userId, companyIds: [companyId], isInstanceAdmin: false, source: "session" });
    const body = (overrides: Record<string, unknown> = {}) => ({
      targetAgentId: cto.id,
      reason: "Jegor ha classificato il task come lavoro del CTO (AGE-8789)",
      expectedStatusVersion: issue!.statusVersion,
      idempotencyKey: "reroute-1",
      ...overrides,
    });
    const path = `/api/issues/${issue!.id}/review-escalation/reroute`;
    return { companyId, humanId, ownerId, adminId, viewerId, operatorId, director, cto, lead, qa, outsider, pausedReviewer,
      policy, review, issue: issue!, lastDecisionId, reviewRequest, wakes, appFor, agentActor, boardActor, body, path };
  }

  async function snapshot(issueId: string, companyId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId)));
    return { row, comments: comments.length, audit: audit.length };
  }

  it("lets a granted manager of the return assignee reroute to the configured reviewer, preserving the stage", async () => {
    const f = await fixture();
    const res = await request(f.appFor(f.agentActor(f.director.id))).post(f.path).send(f.body());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.replayed).toBe(false);

    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(saved).toMatchObject({ status: "in_review", assigneeAgentId: f.cto.id, assigneeUserId: null });
    expect(saved!.executionPolicy).toEqual(f.policy);
    expect(saved!.executionState).toEqual({
      status: "pending",
      currentStageId: f.review.id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: f.cto.id, userId: null },
      returnAssignee: { type: "agent", agentId: f.lead.id, userId: null },
      reviewRequest: f.reviewRequest,
      completedStageIds: [],
      lastDecisionId: f.lastDecisionId,
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 0,
    });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorAgentId).toBe(f.director.id);
    expect(comments[0]!.body).toContain("Jegor ha classificato");

    const audit = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, "issue.review_escalation_rerouted")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "agent", actorId: f.director.id });
    expect(audit[0]!.details).toMatchObject({
      stageId: f.review.id,
      idempotencyKey: "reroute-1",
      reason: "Jegor ha classificato il task come lavoro del CTO (AGE-8789)",
      accessBasis: { kind: "grant", permissionKey: PERMISSION, scope: { issueIds: [f.issue.id] }, grantedByUserId: f.humanId },
      before: { assigneeUserId: f.humanId, assigneeAgentId: null, participant: { type: "user", userId: f.humanId }, changesRequestedCount: 4 },
      after: { assigneeAgentId: f.cto.id, assigneeUserId: null, participant: { type: "agent", agentId: f.cto.id }, changesRequestedCount: 0 },
      commentId: comments[0]!.id,
    });

    expect(f.wakes.map((wake) => wake.agentId)).toEqual([f.cto.id]);
    expect(f.wakes[0]!.options.payload).toMatchObject({ issueId: f.issue.id, mutation: "review_escalation_rerouted" });
  });

  it.each(["owner", "admin"] as const)("lets a board %s reroute without a grant", async (role) => {
    const f = await fixture({ grantTo: "none" });
    const userId = role === "owner" ? f.ownerId : f.adminId;
    const res = await request(f.appFor(f.boardActor(userId))).post(f.path).send(f.body());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(saved).toMatchObject({ assigneeAgentId: f.cto.id, assigneeUserId: null, status: "in_review" });
    const [audit] = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, "issue.review_escalation_rerouted")));
    expect(audit).toMatchObject({ actorType: "user", actorId: userId });
    expect(audit!.details).toMatchObject({ accessBasis: { kind: "membership", membershipRole: role } });
    expect(f.wakes.map((wake) => wake.agentId)).toEqual([f.cto.id]);
  });

  describe("forbidden actors leave the issue untouched", () => {
    const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Actor, Parameters<typeof fixture>[0]?]> = [
      ["agent without grant", (f) => f.agentActor(f.director.id), { grantTo: "none" }],
      ["granted agent outside the return assignee chain (CTO)", (f) => f.agentActor(f.cto.id), { grantTo: "cto" }],
      ["granted manager whose grant names another issue", (f) => f.agentActor(f.director.id), { grantScope: { issueIds: [randomUUID()] } }],
      ["granted manager with an unscoped grant", (f) => f.agentActor(f.director.id), { grantScope: null }],
      ["agent of another company", (f) => ({ type: "agent", agentId: f.director.id, companyId: randomUUID(), source: "agent_key" })],
      ["board viewer", (f) => f.boardActor(f.viewerId)],
      ["board operator", (f) => f.boardActor(f.operatorId)],
      ["board user of another company", (f) => ({ type: "board", userId: "stranger", companyIds: [randomUUID()], isInstanceAdmin: false, source: "session" })],
    ];
    it.each(cases)("%s", async (_label, actorFor, opts) => {
      const f = await fixture(opts);
      const before = await snapshot(f.issue.id, f.companyId);
      const res = await request(f.appFor(actorFor(f))).post(f.path).send(f.body());
      expect([403, 404], JSON.stringify(res.body)).toContain(res.status);
      if (_label !== "agent of another company" && _label !== "board user of another company") expect(res.status).toBe(403);
      expect(await snapshot(f.issue.id, f.companyId)).toEqual(before);
      expect(f.wakes).toEqual([]);
    });
  });

  describe("invalid targets and bodies are rejected without mutation", () => {
    const cases: Array<[string, number, (f: Awaited<ReturnType<typeof fixture>>) => Record<string, unknown>]> = [
      ["target not a stage participant (QA of a later stage)", 422, (f) => f.body({ targetAgentId: f.qa.id })],
      ["target is the return assignee", 422, (f) => f.body({ targetAgentId: f.lead.id })],
      ["paused target", 422, (f) => f.body({ targetAgentId: f.pausedReviewer.id })],
      ["unknown target", 422, (f) => f.body({ targetAgentId: randomUUID() })],
      ["empty reason", 422, (f) => f.body({ reason: "   " })],
      ["missing idempotency key", 400, (f) => { const { idempotencyKey: _k, ...rest } = f.body(); return rest; }],
      ["stale expected version", 409, (f) => f.body({ expectedStatusVersion: f.issue.statusVersion + 1 })],
    ];
    it.each(cases)("%s", async (_label, status, bodyFor) => {
      const f = await fixture();
      const before = await snapshot(f.issue.id, f.companyId);
      const res = await request(f.appFor(f.agentActor(f.director.id))).post(f.path).send(bodyFor(f));
      expect(res.status, JSON.stringify(res.body)).toBe(status);
      expect(await snapshot(f.issue.id, f.companyId)).toEqual(before);
      expect(f.wakes).toEqual([]);
    });
  });

  describe("state preconditions return 409 without mutation", () => {
    const cases: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Record<string, unknown>]> = [
      ["stage not pending", (f) => ({ executionState: { ...(f.issue.executionState as object), status: "changes_requested" } })],
      ["issue not in review", (f) => ({ status: "in_progress" })],
      ["participant not escalated (agent)", (f) => ({ assigneeUserId: null, assigneeAgentId: f.cto.id,
        executionState: { ...(f.issue.executionState as object), currentParticipant: { type: "agent", agentId: f.cto.id, userId: null } } })],
      ["rounds not exhausted", (f) => ({ executionState: { ...(f.issue.executionState as object), changesRequestedCount: 3 } })],
      ["assignee differs from the escalated participant", (f) => ({ assigneeUserId: f.ownerId })],
    ];
    it.each(cases)("%s", async (_label, patchFor) => {
      const f = await fixture();
      await db.update(issues).set(patchFor(f) as any).where(eq(issues.id, f.issue.id));
      const before = await snapshot(f.issue.id, f.companyId);
      const res = await request(f.appFor(f.agentActor(f.director.id))).post(f.path).send(f.body({ expectedStatusVersion: before.row!.statusVersion }));
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await snapshot(f.issue.id, f.companyId)).toEqual(before);
      expect(f.wakes).toEqual([]);
    });
  });

  it("replays an identical request idempotently and rejects key reuse with another body", async () => {
    const f = await fixture();
    const app = f.appFor(f.agentActor(f.director.id));
    const first = await request(app).post(f.path).send(f.body());
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const afterFirst = await snapshot(f.issue.id, f.companyId);

    const replay = await request(app).post(f.path).send(f.body());
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.issue.id).toBe(f.issue.id);
    expect(await snapshot(f.issue.id, f.companyId)).toEqual(afterFirst);

    const misuse = await request(app).post(f.path).send(f.body({ reason: "altro motivo" }));
    expect(misuse.status, JSON.stringify(misuse.body)).toBe(409);
    expect(await snapshot(f.issue.id, f.companyId)).toEqual(afterFirst);
    expect(f.wakes).toHaveLength(1);
  });

  it("serializes concurrent duplicate requests: one write, one replay", async () => {
    const f = await fixture();
    const app = f.appFor(f.agentActor(f.director.id));
    const [a, b] = await Promise.all([
      request(app).post(f.path).send(f.body()),
      request(app).post(f.path).send(f.body()),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.replayed, b.body.replayed].sort()).toEqual([false, true]);
    const audit = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, f.issue.id), eq(activityLog.action, "issue.review_escalation_rerouted")));
    expect(audit).toHaveLength(1);
    expect(f.wakes).toHaveLength(1);
  });

  it("loses cleanly to a concurrent human decision holding the row lock", async () => {
    const f = await fixture();
    const holder = createDb(temporary.connectionString, { maxConnections: 1 });
    const probe = createDb(temporary.connectionString, { maxConnections: 1 });
    let ready!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holderPid = 0;
    const decision = holder.transaction(async (tx) => {
      await tx.update(issues).set({
        status: "in_progress",
        assigneeUserId: null,
        assigneeAgentId: f.lead.id,
        statusVersion: sql`${issues.statusVersion} + 1`,
        executionState: { ...(f.issue.executionState as object), status: "changes_requested", changesRequestedCount: 0 },
      }).where(eq(issues.id, f.issue.id));
      holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
      ready();
      await gate;
    });
    await locked;
    const reroute = request(f.appFor(f.agentActor(f.director.id))).post(f.path).send(f.body()).then((r) => r);
    let waiting = false;
    try {
      const deadline = Date.now() + 5_000;
      while (!waiting && Date.now() < deadline) {
        const [row] = await probe.execute<{ waiting: boolean }>(sql`
          select exists (select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and ${holderPid} = any(pg_blocking_pids(pid))) as waiting`);
        waiting = row!.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      release();
      await decision;
    }
    const res = await reroute;
    expect(waiting, "reroute must wait on the issue row lock").toBe(true);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(saved).toMatchObject({ status: "in_progress", assigneeAgentId: f.lead.id });
    expect(f.wakes).toEqual([]);
  });

  it("starts a fresh round cycle and a second escalation of the same stage needs the human", async () => {
    const f = await fixture();
    const app = f.appFor(f.agentActor(f.director.id));
    expect((await request(app).post(f.path).send(f.body())).status).toBe(200);
    const [rerouted] = await db.select().from(issues).where(eq(issues.id, f.issue.id));

    // Next round: the reviewer requests changes and the issue goes back to the lead, not to the human.
    const nextRound = applyIssueExecutionPolicyTransition({
      issue: rerouted as any,
      policy: f.policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: f.cto.id },
      commentBody: "Mancano gli screenshot del collaudo",
    });
    expect(nextRound.patch).toMatchObject({ status: "in_progress", assigneeAgentId: f.lead.id });
    expect(nextRound.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 1 });

    // Exhaust the new cycle: the fourth agent round escalates to the human again.
    const exhausted = applyIssueExecutionPolicyTransition({
      issue: { ...(rerouted as any), executionState: { ...(rerouted!.executionState as object), changesRequestedCount: 3 } },
      policy: f.policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: f.cto.id },
      commentBody: "Quarto giro",
    });
    expect(exhausted.patch).toMatchObject({ status: "in_review", assigneeUserId: f.humanId, assigneeAgentId: null });
    await db.update(issues).set({ ...(exhausted.patch as any), statusVersion: sql`${issues.statusVersion} + 1` }).where(eq(issues.id, f.issue.id));
    const before = await snapshot(f.issue.id, f.companyId);

    const second = await request(app).post(f.path)
      .send(f.body({ idempotencyKey: "reroute-2", expectedStatusVersion: before.row!.statusVersion }));
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(second.body.details?.code ?? second.body.code).toBe("review_reroute_already_used");
    expect(await snapshot(f.issue.id, f.companyId)).toEqual(before);
  });

  it("keeps the generic PATCH protected for the escalated hold", () => {
    return fixture().then((f) => {
      expect(() => applyIssueExecutionPolicyTransition({
        issue: f.issue as any,
        policy: f.policy,
        requestedAssigneePatch: { assigneeAgentId: f.cto.id },
        actor: { agentId: f.director.id },
      })).toThrow("Only the escalated reviewer can advance the current execution stage");
    });
  });

  it("rejects the generic PATCH route for a granted manager (422, no mutation)", async () => {
    const f = await fixture();
    const before = await snapshot(f.issue.id, f.companyId);
    const res = await request(f.appFor(f.agentActor(f.director.id)))
      .patch(`/api/issues/${f.issue.id}`).send({ assigneeAgentId: f.cto.id });
    expect([403, 409, 422], JSON.stringify(res.body)).toContain(res.status);
    const after = await snapshot(f.issue.id, f.companyId);
    expect(after.row).toEqual(before.row);
  });
});
