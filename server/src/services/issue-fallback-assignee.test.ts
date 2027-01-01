import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, issues, projects } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { issueService } from "./issues.js";
import { resolveIssueFallbackAssignee } from "./issue-fallback-assignee.js";

describe("open issue owner fallback", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("issue-owner-fallback-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Owner fallback", issuePrefix: `O${companyId.slice(0, 6)}` });
    const [director] = await db.insert(agents).values({ companyId, name: "Director", role: "ceo", status: "idle" }).returning();
    const [lead] = await db.insert(agents).values({ companyId, name: "Lead", status: "idle", reportsTo: director!.id }).returning();
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", status: "terminated", reportsTo: lead!.id }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Product", leadAgentId: lead!.id }).returning();
    return { companyId, director: director!, lead: lead!, worker: worker!, project: project! };
  }

  it("routes work from a terminated worker to their available manager", async () => {
    const f = await fixture();
    expect(await resolveIssueFallbackAssignee(db, {
      companyId: f.companyId, previousAssigneeAgentId: f.worker.id,
      excludeAgentId: f.worker.id,
    })).toBe(f.lead.id);
  });

  it("assigns newly created todo work to the project lead", async () => {
    const f = await fixture();
    const task = await issueService(db).create(f.companyId, {
      title: "Unassigned product task", status: "todo", projectId: f.project.id,
      description: "## Verifica\n- The task has a reachable owner in the project.",
    });
    expect(task.assigneeAgentId).toBe(f.lead.id);
  });

  it("keeps nested work with its active parent owner before escalating to that owner's manager", async () => {
    const f = await fixture();
    const parent = await issueService(db).create(f.companyId, {
      title: "Parent work", status: "todo", assigneeAgentId: f.lead.id,
    });
    const child = await issueService(db).create(f.companyId, {
      title: "Nested work", status: "todo", parentId: parent.id,
    });
    expect(child.assigneeAgentId).toBe(f.lead.id);
  });

  it("routes explicit unassignment to the current owner's manager", async () => {
    const f = await fixture();
    const task = await issueService(db).create(f.companyId, {
      title: "Assigned product task", status: "todo", projectId: f.project.id,
      assigneeAgentId: f.lead.id,
      description: "## Verifica\n- The task has a reachable owner in the project.",
    });
    await issueService(db).update(task.id, { assigneeAgentId: null });
    const [saved] = await db.select({ assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(eq(issues.id, task.id));
    expect(saved?.assigneeAgentId).toBe(f.director.id);
  });

  it("rejects ownerless open creation and reopening atomically", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "No owner", issuePrefix: `N${companyId.slice(0, 6)}` });
    await expect(issueService(db).create(companyId, {
      title: "Cannot open without owner", status: "todo",
    })).rejects.toMatchObject({ status: 422 });
    expect(await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).toEqual([]);

    const draft = await issueService(db).create(companyId, { title: "Draft", status: "backlog" });
    await expect(issueService(db).update(draft.id, { status: "todo" })).rejects.toMatchObject({ status: 422 });
    const [saved] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(eq(issues.id, draft.id));
    expect(saved).toEqual({ status: "backlog", assigneeAgentId: null });
  });

  it("resolves an active project lead when reopening a draft", async () => {
    const f = await fixture();
    const draft = await issueService(db).create(f.companyId, { title: "Project draft", status: "backlog" });
    const reopened = await issueService(db).update(draft.id, { status: "todo", projectId: f.project.id });
    expect(reopened!.assigneeAgentId).toBe(f.lead.id);
    expect(reopened!.status).toBe("todo");
  });

  it("refuses to reopen a legacy draft assigned to a terminated agent", async () => {
    const f = await fixture();
    const [draft] = await db.insert(issues).values({
      companyId: f.companyId, title: "Legacy draft", status: "backlog",
      assigneeAgentId: f.worker.id,
    }).returning();
    await expect(issueService(db).update(draft!.id, { status: "todo" })).rejects.toMatchObject({ status: 409 });
    const [saved] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, draft!.id));
    expect(saved?.status).toBe("backlog");
  });

  it("repairs legacy ownerless open work on any write when an owner is reachable", async () => {
    const f = await fixture();
    const [orphan] = await db.insert(issues).values({
      companyId: f.companyId, title: "Legacy orphan", status: "todo", projectId: f.project.id,
    }).returning();
    const updated = await issueService(db).update(orphan!.id, { title: "Legacy orphan, renamed" });
    expect(updated?.assigneeAgentId).toBe(f.lead.id);
  });

  it("never lets a status or owner write leave open work ownerless, but does not block other writes", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "No owner yet", issuePrefix: `L${companyId.slice(0, 6)}` });
    const [orphan] = await db.insert(issues).values({
      companyId, title: "Legacy orphan", status: "todo",
    }).returning();
    await expect(issueService(db).update(orphan!.id, { status: "in_progress" })).rejects.toMatchObject({ status: 422 });
    await expect(issueService(db).update(orphan!.id, { assigneeAgentId: null })).rejects.toMatchObject({ status: 422 });
    const renamed = await issueService(db).update(orphan!.id, { title: "Renamed while waiting for an owner" });
    expect(renamed).toMatchObject({ status: "todo", assigneeAgentId: null, title: "Renamed while waiting for an owner" });
  });
});
