import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { issueService } from "./issues.js";
import { reconcileParentsOfCompletedChildren } from "./children-completed-reconciler.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping children-completed reconciler tests: ${support.reason}`);

describe.skipIf(!support.supported)("children completed reconciler", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-children-completed-reconciler");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function family(childStatuses: string[]) {
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    const [co] = await db.insert(companies).values({ name: `Co ${suffix}`, issuePrefix: `C${suffix}` }).returning();
    const [lead] = await db.insert(agents).values({ companyId: co.id, name: "Lead", role: "ceo", status: "active", adapterType: "process", adapterConfig: {} }).returning();
    const [worker] = await db.insert(agents).values({ companyId: co.id, name: "Worker", role: "engineer", status: "active", adapterType: "process", adapterConfig: {} }).returning();
    const [parent] = await db.insert(issues).values({ companyId: co.id, title: "parent", status: "in_progress", assigneeAgentId: lead.id }).returning();
    const children = [];
    for (const status of childStatuses) {
      const [child] = await db.insert(issues).values({ companyId: co.id, title: `child ${status}`, status, parentId: parent.id, assigneeAgentId: worker.id }).returning();
      children.push(child);
    }
    return { co, lead, parent, children };
  }
  const run = (enqueueWakeup = vi.fn(async () => null)) => ({
    enqueueWakeup,
    go: (companyId: string) => reconcileParentsOfCompletedChildren(db, { issues: issueService(db), enqueueWakeup: enqueueWakeup as never }, { minAgeMs: 0, companyId }),
  });

  it("wakes the assignee of a parent whose children are all closed and nobody woke it", async () => {
    const f = await family(["done", "cancelled"]);
    const r = run();
    expect(await r.go(f.co.id)).toBe(1);
    expect(r.enqueueWakeup).toHaveBeenCalledTimes(1);
    const [agentId, opts] = r.enqueueWakeup.mock.calls[0] as unknown as [string, { reason: string; payload: { issueId: string } }];
    expect(agentId).toBe(f.lead.id);
    expect(opts).toMatchObject({ reason: "issue_children_completed", payload: { issueId: f.parent.id } });
  });

  it("does nothing while a child is still open", async () => {
    const f = await family(["done", "in_progress"]);
    const r = run();
    expect(await r.go(f.co.id)).toBe(0);
    expect(r.enqueueWakeup).not.toHaveBeenCalled();
  });

  it("does nothing when the assignee already ran or has a wake since the last child closed", async () => {
    const withRun = await family(["done"]);
    await db.insert(heartbeatRuns).values({ companyId: withRun.co.id, agentId: withRun.lead.id, status: "succeeded", invocationSource: "timer", contextSnapshot: { issueId: withRun.parent.id }, createdAt: new Date(Date.now() + 1000) });
    const withWake = await family(["done"]);
    await db.insert(agentWakeupRequests).values({ companyId: withWake.co.id, agentId: withWake.lead.id, source: "automation", status: "queued", payload: { issueId: withWake.parent.id }, requestedAt: new Date(Date.now() + 1000) });
    const r = run();
    expect(await r.go(withRun.co.id)).toBe(0);
    expect(await r.go(withWake.co.id)).toBe(0);
  });

  it("is idempotent: a second pass after the wake exists enqueues nothing more", async () => {
    const f = await family(["done"]);
    const enqueue = vi.fn(async (agentId: string, opts: { payload: { issueId: string } }) => {
      await db.insert(agentWakeupRequests).values({ companyId: f.co.id, agentId, source: "automation", status: "queued", payload: opts.payload });
      return null;
    });
    const r = run(enqueue as never);
    expect(await r.go(f.co.id)).toBe(1);
    expect(await r.go(f.co.id)).toBe(0);
  });
});
