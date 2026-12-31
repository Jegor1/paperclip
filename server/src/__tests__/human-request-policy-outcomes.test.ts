import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueThreadInteractions,
  issues,
  sharedHumanRequestSubscribers,
  sharedHumanRequests,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { classifyHumanRequest } from "../services/human-request-policy.js";
import { sharedHumanRequestService } from "../services/shared-human-requests.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

// AGE-8349 (AGE-8326 points 2 and 4): only R1–R9 matters reach Jegor; commands,
// secrets, manual connections and tests are refused with the right owner; a
// request has a deadline and one outcome that resumes or cancels every
// subscribed task. A deadline never becomes a yes.

const base = { decisionKind: "R2", action: "delete_r2_objects", title: "Cancellare oggetti R2", prompt: "Posso cancellare questi oggetti?", detailsMarkdown: null };

describe("classifyHumanRequest", () => {
  it("accepts an R1–R9 decision", () => {
    expect(classifyHumanRequest(base)).toEqual({ ok: true });
    expect(classifyHumanRequest({ ...base, decisionKind: "r7" })).toEqual({ ok: true });
  });

  // AGE-11601: R9 (infrastruttura critica, rischio legale, posta personale di
  // Jegor — decisioni.md) is a reserved matter like R1–R8.
  it("accepts an R9 matter", () => {
    const r9 = { decisionKind: "R9", action: "personal_mail", title: "Posta personale di Jegor", prompt: "Rispondo io a questa email personale o la lasci a te?", detailsMarkdown: null };
    expect(classifyHumanRequest(r9)).toEqual({ ok: true });
    expect(classifyHumanRequest({ ...r9, decisionKind: "r9" })).toEqual({ ok: true });
  });

  it.each([
    ["command", { ...base, decisionKind: "R7", prompt: "Esegui il comando sul terminale:\n```\nsudo systemctl restart x\n```" }, "IT"],
    ["secret", { ...base, decisionKind: "R7", prompt: "Mi passi il token API di Stripe?" }, "Sicurezza"],
    ["manual_connection", { ...base, decisionKind: "R7", title: "Collegare a mano l'account Google", prompt: "Fai il login OAuth e collega il servizio" }, "IT"],
    ["test", { ...base, decisionKind: "R7", prompt: "Puoi testare l'app e dirmi se funziona?" }, "CTO"],
    ["secret", { ...base, decisionKind: "secret" }, "Sicurezza"],
    ["command", { ...base, decisionKind: "comando" }, "IT"],
    ["test", { ...base, decisionKind: "collaudo" }, "CTO"],
    ["manual_connection", { ...base, decisionKind: "collegamento" }, "IT"],
  ])("refuses %s and routes it to %s", (category, input, destination) => {
    const verdict = classifyHumanRequest(input);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.category).toBe(category);
    expect(verdict.destination).toBe(destination);
    expect(verdict.rule).toContain("richieste-jegor.md");
    expect(verdict.rule).toContain("decisioni.md");
  });

  it("refuses a matter that is not reserved to Jegor", () => {
    for (const decisionKind of ["R10", "R0", "merge", "D7b"]) {
      const verdict = classifyHumanRequest({ ...base, decisionKind });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.category).toBe("not_reserved");
        expect(verdict.rule).toContain("decisioni.md");
      }
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("human request policy and shared outcome (AGE-8349)", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const agentA = randomUUID();
  const agentB = randomUUID();
  const boardUserId = "board-user";
  let counter = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-human-request-policy-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Policy", issuePrefix: "POL", defaultResponsibleUserId: boardUserId });
    await db.insert(agents).values([
      { id: agentA, companyId, name: "Coder A", role: "engineer", adapterType: "codex_local" },
      { id: agentB, companyId, name: "Coder B", role: "engineer", adapterType: "codex_local" },
    ]);
    await db.insert(authUsers).values({ id: boardUserId, name: "Board", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner" });
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  async function agentIssue(agentId: string, parentId: string | null = null) {
    counter += 1;
    const [row] = await db.insert(issues).values({
      companyId, title: `Lavoro ${counter}`, status: parentId ? "todo" : "in_progress", assigneeAgentId: agentId,
      identifier: `POL-${1000 + counter}`, priority: "medium", parentId,
    }).returning();
    return row!;
  }

  function boardApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: boardUserId, source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function companyCounts() {
    const reqs = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.companyId, companyId));
    const inter = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.companyId, companyId));
    const userTasks = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.assigneeUserId, boardUserId)));
    return { requests: reqs.length, interactions: inter.length, userTasks: userTasks.length, issues: (await db.select().from(issues).where(eq(issues.companyId, companyId))).length };
  }

  it.each([
    ["command", "IT", { decisionKind: "R7", prompt: "Lancia questo comando sul terminale: `ssh agenzia-db`" }],
    ["secret", "Sicurezza", { decisionKind: "R7", prompt: "Serve la API key di OpenRouter per il progetto" }],
    ["manual_connection", "IT", { decisionKind: "R7", title: "Collegamento manuale", prompt: "Fai il login e collega Google Drive a mano" }],
    ["test", "CTO", { decisionKind: "R7", prompt: "Puoi collaudare la build e verificare che funzioni?" }],
  ])("API refuses a %s request with rule and owner %s, creating no task or card", async (category, destination, override) => {
    const task = await agentIssue(agentA);
    const before = await companyCounts();
    const res = await request(boardApp()).post(`/api/issues/${task.id}/human-requests`).send({
      addresseeUserId: boardUserId, action: "do_it", resources: ["x"], title: "Richiesta", prompt: "x", ...override,
    });
    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "human_request_not_for_jegor", category, destination });
    expect(res.body.details.rule).toContain("richieste-jegor.md");
    expect(res.body.details.rule).toContain("decisioni.md");
    expect(res.body.error).toContain(destination);
    const after = await companyCounts();
    expect(after).toEqual({ ...before, issues: before.issues });
    expect(after.userTasks).toBe(0);
  });

  it("API accepts an R2 request with a deadline", async () => {
    const task = await agentIssue(agentA);
    const res = await request(boardApp()).post(`/api/issues/${task.id}/human-requests`).send({
      addresseeUserId: boardUserId, decisionKind: "R2", action: "delete_r2_objects", resources: ["api/1"],
      title: "Cancellare", prompt: "Posso cancellare?", expiresInHours: 5,
    });
    expect(res.status).toBe(201);
    const expiresAt = new Date(res.body.request.expiresAt).getTime();
    expect(Math.abs(expiresAt - (Date.now() + 5 * 3600_000))).toBeLessThan(60_000);
  });

  async function twoSubscribers(resource: string, expiresInHours?: number) {
    const taskA = await agentIssue(agentA);
    const taskB = await agentIssue(agentB);
    const depA = await agentIssue(agentA, taskA.id);
    const depB = await agentIssue(agentB, taskB.id);
    const svc = sharedHumanRequestService(db);
    const input = {
      addresseeUserId: boardUserId, decisionKind: "R2", action: "delete_r2_objects", resources: [resource],
      title: "Cancellare", prompt: "Posso cancellare?", expiresInHours,
    };
    const a = await svc.requestOrSubscribe(taskA, { ...input, dependentIssueId: depA.id }, { agentId: agentA });
    const b = await svc.requestOrSubscribe(taskB, { ...input, dependentIssueId: depB.id }, { agentId: agentB });
    expect(b.request.id).toBe(a.request.id);
    return { taskA, taskB, depA, depB, request: a.request, svc };
  }

  async function statusOf(ids: string[]) {
    const rows = await db.select({ id: issues.id, status: issues.status }).from(issues).where(inArray(issues.id, ids));
    return Object.fromEntries(rows.map((r) => [r.id, r.status]));
  }

  async function audit(requestId: string) {
    const rows = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    const mine = rows.filter((r) => (r.details as Record<string, unknown> | null)?.requestId === requestId);
    return {
      resolved: mine.filter((r) => r.action === "issue.human_request_resolved"),
      outcomes: mine.filter((r) => r.action === "issue.human_request_outcome"),
    };
  }

  function fakeWake() {
    return vi.fn(async (_agentId: string, _opts: Record<string, unknown>) => ({ id: randomUUID() }));
  }

  it("yes: one outcome, audit, both subscribed tasks woken once, dependent work kept", async () => {
    const { taskA, taskB, depA, depB, request: req, svc } = await twoSubscribers("yes/1");
    await issueThreadInteractionService(db).acceptInteraction(
      { id: taskA.id, companyId, projectId: null, goalId: null, status: taskA.status }, req.interactionId, {}, { userId: boardUserId },
    );
    await expect(issueThreadInteractionService(db).rejectInteraction(
      { id: taskA.id, companyId, status: taskA.status }, req.interactionId, {}, { userId: boardUserId },
    )).rejects.toMatchObject({ status: 409 });

    const [row] = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.id, req.id));
    expect(row!.status).toBe("accepted");
    const subs = await db.select().from(sharedHumanRequestSubscribers).where(eq(sharedHumanRequestSubscribers.requestId, req.id));
    expect(subs.map((s) => s.outcome)).toEqual(["accepted", "accepted"]);
    expect(await statusOf([depA.id, depB.id])).toEqual({ [depA.id]: "todo", [depB.id]: "todo" });
    const log = await audit(req.id);
    expect(log.resolved).toHaveLength(1);
    expect(log.outcomes.map((r) => r.entityId).sort()).toEqual([taskA.id, taskB.id].sort());

    const wake = fakeWake();
    await svc.sweep(new Date(), { wake });
    expect(wake.mock.calls.map((c) => c[0]).sort()).toEqual([agentA, agentB].sort());
    expect(wake.mock.calls.every((c) => (c[1].payload as Record<string, unknown>).humanRequestOutcome === "accepted")).toBe(true);
    await svc.sweep(new Date(), { wake });
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("no: one outcome, dependent work cancelled for both, agents woken for the rest", async () => {
    const { taskA, taskB, depA, depB, request: req, svc } = await twoSubscribers("no/1");
    await issueThreadInteractionService(db).rejectInteraction(
      { id: req.originIssueId, companyId, status: "in_progress" }, req.interactionId, { reason: "no" }, { userId: boardUserId },
    );
    const [row] = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.id, req.id));
    expect(row!.status).toBe("rejected");
    expect(await statusOf([depA.id, depB.id])).toEqual({ [depA.id]: "cancelled", [depB.id]: "cancelled" });
    expect(await statusOf([taskA.id, taskB.id])).toEqual({ [taskA.id]: "in_progress", [taskB.id]: "in_progress" });
    const log = await audit(req.id);
    expect(log.resolved).toHaveLength(1);
    expect(log.outcomes).toHaveLength(2);

    const wake = fakeWake();
    await svc.sweep(new Date(), { wake });
    expect(wake.mock.calls.map((c) => c[0]).sort()).toEqual([agentA, agentB].sort());
    expect(wake.mock.calls.every((c) => (c[1].payload as Record<string, unknown>).humanRequestOutcome === "rejected")).toBe(true);
  });

  it("timeout: expires the card, never counts as yes, cancels dependent work and wakes both once", async () => {
    const { taskA, taskB, depA, depB, request: req, svc } = await twoSubscribers("timeout/1", 1);
    const wake = fakeWake();
    // Before the deadline nothing happens.
    await svc.sweep(new Date(), { wake });
    expect(wake).not.toHaveBeenCalled();

    const later = new Date(Date.now() + 2 * 3600_000);
    await Promise.all([svc.sweep(later, { wake }), svc.sweep(later, { wake })]);
    const [interaction] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, req.interactionId));
    expect(interaction!.status).toBe("expired");
    const [row] = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.id, req.id));
    expect(row!.status).toBe("expired");
    expect(await statusOf([depA.id, depB.id])).toEqual({ [depA.id]: "cancelled", [depB.id]: "cancelled" });
    const log = await audit(req.id);
    expect(log.resolved).toHaveLength(1);
    expect(log.outcomes.map((r) => r.entityId).sort()).toEqual([taskA.id, taskB.id].sort());
    expect(wake.mock.calls.map((c) => c[0]).sort()).toEqual([agentA, agentB].sort());

    // A late yes is refused and changes nothing.
    await expect(issueThreadInteractionService(db).acceptInteraction(
      { id: req.originIssueId, companyId, projectId: null, goalId: null, status: "in_progress" }, req.interactionId, {}, { userId: boardUserId },
    )).rejects.toMatchObject({ status: 409 });
    const [still] = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.id, req.id));
    expect(still!.status).toBe("expired");
  });

  it("a yes arriving after the deadline but before the sweep is refused", async () => {
    const { taskA, request: req } = await twoSubscribers("late/1", 1);
    await db.update(sharedHumanRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sharedHumanRequests.id, req.id));
    await expect(issueThreadInteractionService(db).acceptInteraction(
      { id: taskA.id, companyId, projectId: null, goalId: null, status: taskA.status }, req.interactionId, {}, { userId: boardUserId },
    )).rejects.toMatchObject({ status: 409 });
    const [interaction] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, req.interactionId));
    expect(interaction!.status).toBe("pending");
    const [row] = await db.select().from(sharedHumanRequests).where(eq(sharedHumanRequests.id, req.id));
    expect(row!.status).toBe("pending");
  });

  it("refuses a dependent issue that is not a direct child of the subscribing task", async () => {
    const task = await agentIssue(agentA);
    const stranger = await agentIssue(agentB);
    await expect(sharedHumanRequestService(db).requestOrSubscribe(task, {
      addresseeUserId: boardUserId, decisionKind: "R2", action: "delete_r2_objects", resources: ["dep/x"],
      title: "Cancellare", prompt: "Posso?", dependentIssueId: stranger.id,
    }, { agentId: agentA })).rejects.toMatchObject({ status: 422 });
  });
});
