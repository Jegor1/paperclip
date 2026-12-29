import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, clipcityCities, clipcityCompanies, companies, companyMemberships, createDb, heartbeatRuns, issueRelations, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

// AGE-8347: a task assigned to a human must never become a new blocker of a
// task assigned to an agent, and agents may not open human requests as plain
// tasks assigned to the board user.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("human blocker gate (AGE-8347)", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const boardUserId = "board-user";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-human-blocker-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({
      id: companyId, name: "Gate", issuePrefix: "GAT", defaultResponsibleUserId: boardUserId,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Coder", role: "engineer", adapterType: "codex_local",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner",
    });
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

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

  /** Le scritture di un agente vanno attribuite a un run (regola di develop). */
  async function agentRunApp(issueId: string) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", contextSnapshot: { issueId } })
      .returning({ id: heartbeatRuns.id });
    return agentApp(run!.id);
  }

  function agentApp(runId?: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", agentId, companyId, source: "agent_key", runId } as never;
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  let counter = 0;
  async function seed(row: { id?: string; title: string; assigneeAgentId?: string | null; assigneeUserId?: string | null; status?: string }) {
    const id = row.id ?? randomUUID();
    counter += 1;
    await db.insert(issues).values({
      id, companyId, identifier: `SEED-${counter}`, priority: "medium",
      status: (row.status ?? "todo") as never, title: row.title,
      assigneeAgentId: row.assigneeAgentId ?? null, assigneeUserId: row.assigneeUserId ?? null,
    });
    return id;
  }

  async function blockersOf(issueId: string) {
    const rows = await db.select({ issueId: issueRelations.issueId }).from(issueRelations)
      .where(and(eq(issueRelations.relatedIssueId, issueId), eq(issueRelations.type, "blocks")));
    return rows.map((row) => row.issueId).sort();
  }

  async function assigneeOf(issueId: string) {
    const [row] = await db.select({ a: issues.assigneeAgentId, u: issues.assigneeUserId }).from(issues).where(eq(issues.id, issueId));
    return row;
  }

  it("create: rejects an agent task blocked by a human task, creating nothing", async () => {
    const humanId = await seed({ title: "Per Jegor", assigneeUserId: boardUserId });
    const res = await request(boardApp()).post(`/api/companies/${companyId}/issues`).send({
      title: "Agent work waiting on human", status: "todo", assigneeAgentId: agentId, blockedByIssueIds: [humanId],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_blocker_for_agent_task");
    expect(JSON.stringify(res.body)).toMatch(/interaction|approval/i);
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, "Agent work waiting on human"));
    expect(created).toHaveLength(0);
    expect(await blockersOf(humanId)).toEqual([]);
  });

  it("patch: rejects a new human blocker on an agent task and keeps relations unchanged", async () => {
    const agentTask = await seed({ title: "Agent task", assigneeAgentId: agentId });
    const prerequisite = await seed({ title: "Agent prerequisite", assigneeAgentId: agentId });
    const humanId = await seed({ title: "Human decision", assigneeUserId: boardUserId });
    await db.insert(issueRelations).values({ companyId, issueId: prerequisite, relatedIssueId: agentTask, type: "blocks" });
    const res = await request(boardApp()).patch(`/api/issues/${agentTask}`).send({ blockedByIssueIds: [prerequisite, humanId] });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_blocker_for_agent_task");
    expect(await blockersOf(agentTask)).toEqual([prerequisite]);
    expect(await assigneeOf(agentTask)).toEqual({ a: agentId, u: null });
  });

  it("patch: keeps a historical human blocker untouched until the migration", async () => {
    const agentTask = await seed({ title: "Legacy agent task", assigneeAgentId: agentId, status: "blocked" });
    const humanId = await seed({ title: "Legacy human request", assigneeUserId: boardUserId });
    const other = await seed({ title: "Other prerequisite", assigneeAgentId: agentId });
    await db.insert(issueRelations).values({ companyId, issueId: humanId, relatedIssueId: agentTask, type: "blocks" });
    const res = await request(boardApp()).patch(`/api/issues/${agentTask}`).send({ blockedByIssueIds: [humanId, other] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await blockersOf(agentTask)).toEqual([humanId, other].sort());
  });

  it("child: rejects a human child that would block its agent parent, creating nothing", async () => {
    const parentId = await seed({ title: "Agent parent", assigneeAgentId: agentId });
    const res = await request(boardApp()).post(`/api/issues/${parentId}/children`).send({
      title: "Human child blocking parent", status: "todo", assigneeUserId: boardUserId, blockParentUntilDone: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_blocker_for_agent_task");
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, "Human child blocking parent"));
    expect(created).toHaveLength(0);
    expect(await blockersOf(parentId)).toEqual([]);
  });

  it("child: a parent reassigned to an agent after the child insert rolls the child back", async () => {
    const parentId = await seed({ title: "Parent without agent" });
    const childTitle = "Human child racing parent reassignment";
    // Simulates a concurrent PATCH landing between the child insert and the
    // parent blocker edge: the insert itself hands the parent to the agent.
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION age8347_race() RETURNS trigger AS $$
      BEGIN
        UPDATE issues SET assignee_agent_id = '${agentId}' WHERE id = '${parentId}';
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER age8347_race AFTER INSERT ON issues
        FOR EACH ROW WHEN (NEW.title = '${childTitle}') EXECUTE FUNCTION age8347_race();
    `));
    try {
      const res = await request(boardApp()).post(`/api/issues/${parentId}/children`).send({
        title: childTitle, status: "todo", assigneeUserId: boardUserId, blockParentUntilDone: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details?.code).toBe("human_blocker_for_agent_task");
    } finally {
      await db.execute(sql.raw("DROP TRIGGER IF EXISTS age8347_race ON issues; DROP FUNCTION IF EXISTS age8347_race();"));
    }
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, childTitle));
    expect(created).toHaveLength(0);
    expect(await blockersOf(parentId)).toEqual([]);
    expect(await assigneeOf(parentId)).toEqual({ a: null, u: null });
  });

  it("child: concurrent with a create blocked by the parent, both finish without deadlock", async () => {
    const parentId = await seed({ title: "Agent parent under concurrent creates", assigneeAgentId: agentId });
    const childTitle = "Agent child racing a create";
    async function waitForLockWaiter() {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const rows = await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
        const n = Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
        if (n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("child request never waited on a lock");
    }
    // T2 follows the lock order of create() with blockedByIssueIds: company
    // row (issue counter) first, then the parent row in syncBlockedByIssueIds.
    // T1 is the child request; it starts while T2 holds the company row.
    let childRequest: Promise<request.Response> | null = null;
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE companies SET issue_counter = issue_counter WHERE id = ${companyId}`);
      childRequest = Promise.resolve(
        request(boardApp()).post(`/api/issues/${parentId}/children`).send({
          title: childTitle, status: "todo", assigneeAgentId: agentId, blockParentUntilDone: true,
        }),
      );
      await waitForLockWaiter();
      await tx.execute(sql`SELECT id FROM issues WHERE id = ${parentId} FOR UPDATE`);
    });
    const res = await childRequest!;
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [created] = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, childTitle));
    expect(created).toBeDefined();
    expect(await blockersOf(parentId)).toEqual([created.id]);
  }, 30_000);

  it("child: a parent with an existing blocker B < P and a concurrent PATCH locking [B, P] do not deadlock", async () => {
    // B sorts before P, as in the QA sequence: a PATCH on another task Q with
    // blockedByIssueIds [B, P] locks B and then P (syncBlockedByIssueIds order).
    const blockerId = `00000000${randomUUID().slice(8)}`;
    const parentId = `ffffffff${randomUUID().slice(8)}`;
    await seed({ id: blockerId, title: "Existing agent blocker B", assigneeAgentId: agentId });
    await seed({ id: parentId, title: "Agent parent P blocked by B", assigneeAgentId: agentId, status: "blocked" });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: parentId, type: "blocks" });
    const childTitle = "Agent child racing a PATCH on B and P";
    async function waitForLockWaiter() {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const rows = await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
        const n = Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
        if (n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("child request never waited on a lock");
    }
    // T2 is a real second transaction following the PATCH lock order: B first,
    // then P. T1 (the child request) starts while T2 holds B. Before the fix
    // T1 held P and waited for B, so T2's lock on P raised 40P01.
    let childRequest: Promise<request.Response> | null = null;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM issues WHERE id = ${blockerId} FOR UPDATE`);
      childRequest = Promise.resolve(
        request(boardApp()).post(`/api/issues/${parentId}/children`).send({
          title: childTitle, status: "todo", assigneeAgentId: agentId, blockParentUntilDone: true,
        }),
      );
      await waitForLockWaiter();
      await tx.execute(sql`SELECT id FROM issues WHERE id = ${parentId} FOR UPDATE`);
    });
    const res = await childRequest!;
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [created] = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, childTitle));
    expect(created).toBeDefined();
    expect(await blockersOf(parentId)).toEqual([blockerId, created.id].sort());
  }, 30_000);

  it("child: a blocker B < P added to the parent between the first read and the parent lock does not deadlock", async () => {
    // QA sequence (fourth review): T1 (child request) reads P without blockers
    // and waits for P; T3 (PATCH of Q with [B, P]) queues on B; T2 (PATCH of
    // P) adds B and commits, so T1 gets P and T3 gets B. Before the fix T1
    // re-read B and waited for B while holding P, and T3 waited for P:
    // P ↔ B deadlock, 40P01 on T1 or T3.
    const blockerId = `00000000${randomUUID().slice(8)}`;
    const parentId = `ffffffff${randomUUID().slice(8)}`;
    await seed({ id: blockerId, title: "Late agent blocker B", assigneeAgentId: agentId });
    await seed({ id: parentId, title: "Agent parent P gaining B", assigneeAgentId: agentId });
    const childTitle = "Agent child racing a late blocker";
    async function waitForLockWaiters(expected: number) {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const rows = await db.execute(sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
        const n = Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
        if (n >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`never reached ${expected} lock waiters`);
    }
    let childRequest: Promise<request.Response> | null = null;
    let thirdTx: Promise<unknown> | null = null;
    // T2 follows the PATCH lock order of syncBlockedByIssueIds on P: B then P.
    await db.transaction(async (t2) => {
      await t2.execute(sql`SELECT id FROM issues WHERE id IN (${blockerId}, ${parentId}) ORDER BY id FOR UPDATE`);
      childRequest = Promise.resolve(
        request(boardApp()).post(`/api/issues/${parentId}/children`).send({
          title: childTitle, status: "todo", assigneeAgentId: agentId, blockParentUntilDone: true,
        }),
      );
      await waitForLockWaiters(1);
      thirdTx = db.transaction(async (t3) => {
        await t3.execute(sql`SELECT id FROM issues WHERE id = ${blockerId} FOR UPDATE`);
        await t3.execute(sql`SELECT id FROM issues WHERE id = ${parentId} FOR UPDATE`);
      });
      await waitForLockWaiters(2);
      await t2.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: parentId, type: "blocks" });
    });
    await expect(thirdTx!).resolves.toBeUndefined();
    const res = await childRequest!;
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [created] = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, childTitle));
    expect(created).toBeDefined();
    expect(await blockersOf(parentId)).toEqual([blockerId, created.id].sort());
  }, 30_000);

  it("reassignment: rejects moving an agent blocker to a human and keeps assignee and relations", async () => {
    const dependent = await seed({ title: "Dependent agent task", assigneeAgentId: agentId, status: "blocked" });
    const blocker = await seed({ title: "Agent blocker", assigneeAgentId: agentId });
    await db.insert(issueRelations).values({ companyId, issueId: blocker, relatedIssueId: dependent, type: "blocks" });
    const res = await request(boardApp()).patch(`/api/issues/${blocker}`).send({ assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_blocker_for_agent_task");
    expect(await assigneeOf(blocker)).toEqual({ a: agentId, u: null });
    expect(await blockersOf(dependent)).toEqual([blocker]);
  });

  it("board: a human task without blockers toward agents stays allowed", async () => {
    const res = await request(boardApp()).post(`/api/companies/${companyId}/issues`).send({
      title: "Board human task", status: "todo", assigneeUserId: boardUserId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.assigneeUserId).toBe(boardUserId);
    const humanBlocker = await seed({ title: "Human prerequisite", assigneeUserId: boardUserId });
    const humanDependent = await request(boardApp()).post(`/api/companies/${companyId}/issues`).send({
      title: "Human waits on human", status: "todo", assigneeUserId: boardUserId, blockedByIssueIds: [humanBlocker],
    });
    expect(humanDependent.status, JSON.stringify(humanDependent.body)).toBe(201);
  });

  it("agent: creating a task assigned to the board user is redirected to the formal flow", async () => {
    const res = await request(agentApp()).post(`/api/companies/${companyId}/issues`).send({
      title: "Agent asks Jegor via task", status: "todo", assigneeUserId: boardUserId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_request_requires_formal_flow");
    expect(res.body.error).toMatch(/request_confirmation/);
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, "Agent asks Jegor via task"));
    expect(created).toHaveLength(0);
  });

  it("agent: creating a child assigned to the board user is redirected to the formal flow", async () => {
    const parentId = await seed({ title: "Agent own task", assigneeAgentId: agentId, status: "in_progress" });
    const res = await request(agentApp()).post(`/api/issues/${parentId}/children`).send({
      title: "Agent child for Jegor", status: "todo", assigneeUserId: boardUserId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details?.code).toBe("human_request_requires_formal_flow");
    const created = await db.select({ id: issues.id }).from(issues).where(eq(issues.title, "Agent child for Jegor"));
    expect(created).toHaveLength(0);
  });

  // T044/T046 (FR-033): Jegor fuori dal mondo, provato sulle rotte e non solo sulla funzione.
  it("agent: create assigned to the board user with a declared reserved matter R1-R9 is accepted", async () => {
    const res = await request(agentApp()).post(`/api/companies/${companyId}/issues`).send({
      title: "Per Jegor R3", status: "todo", assigneeUserId: boardUserId, description: "Materia riservata: R3\nCosa cambia per te.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.assigneeUserId).toBe(boardUserId);
  });

  it("agent: create assigned to the board user with a bogus matter (R0, R10) is still refused", async () => {
    for (const description of ["Materia riservata: R0", "Materia riservata: R10"]) {
      const res = await request(agentApp()).post(`/api/companies/${companyId}/issues`).send({
        title: `Per Jegor ${description.length}`, status: "todo", assigneeUserId: boardUserId, description,
      });
      expect(res.status, description).toBe(422);
    }
  });

  it("agent: child assigned to the board user with a declared reserved matter is accepted", async () => {
    const parentId = await seed({ title: "Agent own task R", assigneeAgentId: agentId, status: "in_progress" });
    const res = await request(agentApp()).post(`/api/issues/${parentId}/children`).send({
      title: "Child per Jegor R7", status: "todo", assigneeUserId: boardUserId, description: "Materia riservata: R7\nDecidi.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  // La guardia R1-R9 vale solo con CLIPCITY_JEGOR_USER_IDS e solo nei progetti ClipCity.
  let cityProject: Promise<{ inCity: string; outside: string }> | undefined;
  function cityProjects() {
    return (cityProject ??= (async () => {
      const [inCity, outside] = await db.insert(projects).values([{ companyId, name: "Torre" }, { companyId, name: "Altro" }]).returning({ id: projects.id });
      await db.insert(clipcityCities).values({ companyId, seed: "guard", gridCols: 20, gridRows: 20 });
      await db.insert(clipcityCompanies).values({ companyId, kind: "product_tower", projectId: inCity!.id });
      return { inCity: inCity!.id, outside: outside!.id };
    })());
  }
  async function seedIn(projectId: string, title: string) {
    const id = await seed({ title, assigneeAgentId: agentId });
    await db.update(issues).set({ projectId }).where(eq(issues.id, id));
    return id;
  }
  async function withJegor<T>(value: string | null, run: () => Promise<T>) {
    if (value) process.env.CLIPCITY_JEGOR_USER_IDS = value;
    try { return await run(); } finally { delete process.env.CLIPCITY_JEGOR_USER_IDS; }
  }
  const mention = `[@Jegor](user://${boardUserId})`;
  const comment = async (issueId: string, body: string) =>
    request(await agentRunApp(issueId)).patch(`/api/issues/${issueId}`).send({ comment: body });

  it("agent: senza CLIPCITY_JEGOR_USER_IDS nessun 422 della guardia, nemmeno in un progetto ClipCity", async () => {
    const { inCity } = await cityProjects();
    const res = await comment(await seedIn(inCity, "Guard off"), `ciao ${mention}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it("agent: con la variabile, menzione fuori R1-R9 rifiutata solo nel progetto ClipCity", async () => {
    const { inCity, outside } = await cityProjects();
    await withJegor(boardUserId, async () => {
      const id = await seedIn(inCity, "Guard on");
      const refused = await comment(id, `ciao ${mention}`);
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.details?.code).toBe("clipcity_jegor_outside_world");
      const accepted = await comment(id, `Materia riservata: R2\nciao ${mention}`);
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      const elsewhere = await comment(await seedIn(outside, "Other project"), `ciao ${mention}`);
      expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
    });
  });

  it("agent: con la variabile, il PATCH che assegna Jegor è fermato dalla guardia solo nel progetto ClipCity", async () => {
    const { inCity, outside } = await cityProjects();
    await withJegor(boardUserId, async () => {
      const assign = async (projectId: string) => {
        const id = await seedIn(projectId, `Assign ${projectId}`);
        return request(await agentRunApp(id)).patch(`/api/issues/${id}`)
          .send({ assigneeAgentId: null, assigneeUserId: boardUserId, description: "ciao\nMateria riservata: R1" });
      };
      const guarded = await assign(inCity);
      expect(guarded.status, JSON.stringify(guarded.body)).toBe(422);
      expect(guarded.body.details?.code).toBe("clipcity_jegor_outside_world");
      const elsewhere = await assign(outside);
      expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
    });
  });
});
