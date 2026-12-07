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
});
