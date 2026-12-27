import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues, projects, routineRuns, routines, routineTriggers } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { routineService } from "../services/routines.ts";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping routine firing recovery tests: ${support.reason}`);

describe.skipIf(!support.supported)("routines never lose a firing", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    process.env.PAPERCLIP_API_URL = "http://localhost:3100";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routines-firing-recovery-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterAll(async () => { await tempDb?.cleanup(); });

  async function fixture(roster: Array<{ key: string; role?: string; status?: string; reportsTo?: string; name?: string }> = []) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: randomUUID(), requireBoardApprovalForNewAgents: false });
    const ids = new Map<string, string>();
    for (const spec of roster) {
      const id = randomUUID();
      ids.set(spec.key, id);
      await db.insert(agents).values({ id, companyId, name: spec.name ?? spec.key, role: spec.role ?? "engineer", status: spec.status ?? "active", reportsTo: spec.reportsTo ? ids.get(spec.reportsTo)! : null, adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    }
    const [project] = await db.insert(projects).values({ companyId, name: "Routines", status: "in_progress" }).returning();
    const wakeups: string[] = [];
    const svc = routineService(db, { heartbeat: { wakeup: async (agentId: string) => { wakeups.push(agentId); return null; } } });
    return { companyId, ids, project, svc, wakeups };
  }
  async function routineWithSchedule(f: Awaited<ReturnType<typeof fixture>>, assigneeKey: string, title = "r") {
    const routine = await f.svc.create(f.companyId, { projectId: f.project.id, goalId: null, parentIssueId: null, title, description: "d", assigneeAgentId: f.ids.get(assigneeKey)!, priority: "medium", status: "active", concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed" }, {});
    const { trigger } = await f.svc.createTrigger(routine.id, { kind: "schedule", cronExpression: "0 0 * * *", timezone: "UTC" }, {});
    const pastDue = new Date(Date.now() - 3_600_000);
    await db.update(routineTriggers).set({ nextRunAt: pastDue }).where(eq(routineTriggers.id, trigger.id));
    return { routine, trigger, pastDue };
  }

  it("a failing row does not stop the other rows, and its firing is retried on the next tick", async () => {
    const f = await fixture([{ key: "a" }]);
    const bad = await routineWithSchedule(f, "a", "bad");
    const good = await routineWithSchedule(f, "a", "good");
    // Required variable without value: dispatch throws before anything is created.
    await db.update(routines).set({ variables: [{ name: "x", label: "x", type: "text", defaultValue: null, required: true, options: [] }] as never }).where(eq(routines.id, bad.routine.id));
    const result = await f.svc.tickScheduledTriggers(new Date());
    expect(result.triggered).toBe(1);
    const [badAfter] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, bad.trigger.id));
    expect(badAfter.nextRunAt?.getTime()).toBe(bad.pastDue.getTime());
    const [goodAfter] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, good.trigger.id));
    expect(goodAfter.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    // The cause is fixed: the very same firing now goes through.
    await db.update(routines).set({ variables: [] }).where(eq(routines.id, bad.routine.id));
    expect((await f.svc.tickScheduledTriggers(new Date())).triggered).toBe(1);
    expect(await db.select().from(routineRuns).where(eq(routineRuns.routineId, bad.routine.id))).toHaveLength(1);
  });

  it("a paused assignee keeps its routine paused: no hand-over", async () => {
    const f = await fixture([{ key: "boss" }, { key: "worker", status: "paused", reportsTo: "boss" }]);
    const { routine } = await routineWithSchedule(f, "worker");
    await f.svc.tickScheduledTriggers(new Date());
    const handed = (await db.select().from(issues).where(eq(issues.originId, routine.id)))
      .filter((issue) => issue.assigneeAgentId === f.ids.get("boss"));
    expect(handed).toHaveLength(0);
    expect(f.wakeups).not.toContain(f.ids.get("boss"));
  });

  it("a terminated assignee hands the firing to its manager", async () => {
    const f = await fixture([{ key: "boss" }, { key: "worker", reportsTo: "boss" }]);
    const { routine } = await routineWithSchedule(f, "worker");
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.ids.get("worker")!));
    expect((await f.svc.tickScheduledTriggers(new Date())).triggered).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.originId, routine.id));
    expect(issue.assigneeAgentId).toBe(f.ids.get("boss"));
    expect(f.wakeups).toContain(f.ids.get("boss"));
  });

  it("without an invokable manager the firing goes to the company CEO", async () => {
    const f = await fixture([{ key: "ceo", role: "ceo", name: "Direzione" }, { key: "worker" }]);
    const { routine } = await routineWithSchedule(f, "worker");
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.ids.get("worker")!));
    expect((await f.svc.tickScheduledTriggers(new Date())).triggered).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.originId, routine.id));
    expect(issue.assigneeAgentId).toBe(f.ids.get("ceo"));
  });
});
