import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, agentTaskSessions, companies, createDb, heartbeatRuns, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { recoveryService } from "../services/recovery/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// AGE-7227: a todo issue assigned to a terminated agent whose latest run is a
// succeeded legacy run (here by the manager that reassigned it) must reach a
// board-owned recovery action, never a wake of the terminated agent.
describe("terminated owner recovery", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("terminated-owner-"); db = createDb(temporary.connectionString); }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function fixture(opts: { status?: "todo" | "in_progress"; latestRun?: "manager" | "owner" | "none" } = {}) {
    const companyId = randomUUID(), managerId = randomUUID(), ownerId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Terminated fixture", issuePrefix: `T${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(agents).values({ id: managerId, companyId, name: "Manager", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(agents).values({ id: ownerId, companyId, name: "Dev", role: "engineer", status: "terminated", reportsTo: managerId, adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Orphan work", status: opts.status ?? "todo", assigneeAgentId: ownerId, responsibleUserId: "fixture-owner" });
    const run = opts.latestRun ?? "manager";
    if (run !== "none") await db.insert(heartbeatRuns).values({ companyId, agentId: run === "manager" ? managerId : ownerId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", contextSnapshot: { issueId }, livenessState: "advanced", resultJson: { summary: "Reassigned." } });
    const recovery = () => recoveryService(db, { enqueueWakeup: async () => { throw new Error("no wake may be attempted"); } });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const wakes = () => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    const issue = async () => (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
    return { companyId, managerId, ownerId, issueId, recovery, runs, wakes, actions, issue };
  }

  it.each(["manager", "owner", "none"] as const)("escalates to a board-owned action without waking the terminated owner (latest run: %s)", async latestRun => {
    const f = await fixture({ latestRun });
    await f.recovery().reconcileStrandedAssignedIssues();
    expect(await f.wakes()).toHaveLength(0);
    expect((await f.runs()).filter(r => r.status !== "succeeded")).toHaveLength(0);
    expect((await f.issue()).status).toBe("blocked");
    expect((await f.issue()).assigneeAgentId).toBe(f.ownerId);
    expect((await f.actions()).filter(a => a.status === "active")).toHaveLength(1);
  });

  it("does not escalate or launch while a pending interaction owns the wait", async () => {
    const f = await fixture();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Continue?" } });
    await f.recovery().reconcileStrandedAssignedIssues();
    expect(await f.wakes()).toHaveLength(0);
    expect((await f.issue()).status).toBe("todo");
  });

  it("leaves an unfinished session goal to its own lifecycle", async () => {
    const f = await fixture();
    await db.insert(agentTaskSessions).values({ companyId: f.companyId, agentId: f.ownerId, adapterType: "codex_local", taskKey: f.issueId, goalStatus: "paused" } as never);
    await f.recovery().reconcileStrandedAssignedIssues();
    expect(await f.wakes()).toHaveLength(0);
    expect((await f.issue()).status).toBe("todo");
  });

  it("is idempotent: a second sweep creates no second action or run", async () => {
    const f = await fixture();
    await f.recovery().reconcileStrandedAssignedIssues();
    await f.recovery().reconcileStrandedAssignedIssues();
    expect((await f.actions()).filter(a => a.status === "active")).toHaveLength(1);
    expect(await f.wakes()).toHaveLength(0);
  });

  it.each([
    { name: "board cancel", run: { status: "cancelled" as const, resultJson: { cancelledByActorType: "user", cancelledByUserId: "board-user" } } },
    { name: "interrupt by comment", run: { status: "cancelled" as const, errorCode: "operator_interrupted" } },
  ])("respects the operator Stop with a terminated owner ($name)", async ({ run }) => {
    const f = await fixture({ latestRun: "none" });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.ownerId, invocationSource: "on_demand", contextSnapshot: { issueId: f.issueId }, ...run });
    await f.recovery().reconcileStrandedAssignedIssues();
    expect(await f.wakes()).toHaveLength(0);
    expect((await f.runs()).filter(r => r.status !== "cancelled")).toHaveLength(0);
    expect(await f.actions()).toHaveLength(0);
    expect((await f.issue()).status).toBe("todo");
  });
});
