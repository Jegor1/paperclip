import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  budgetIncidents,
  budgetPolicies,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.ts";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
  persistActivity: vi.fn(async () => ({ activity: null, publication: null })),
}));

// Budget policies no longer hold or pause work (AGE-11875): the only hard stop
// is the provider-credit gate.

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_BUDGETS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("budgetService release gate enforcement", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    await import("../services/agent-lifecycle.js");
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-budgets-service-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    await db.delete(budgetIncidents);
    await db.delete(approvals);
    await db.delete(budgetPolicies);
    await db.delete(costEvents);
    await db.delete(nativeRunFinalizations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
    mockLogActivity.mockClear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function createBudgetFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Budget Agent SECRET_TOKEN_SHOULD_NOT_LEAK",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Budget Project",
      status: "in_progress",
    });

    return { companyId, agentId, projectId };
  }

  async function insertCostEvent(input: {
    companyId: string;
    agentId: string;
    projectId?: string | null;
    costCents: number;
    occurredAt?: Date;
  }) {
    const [event] = await db
      .insert(costEvents)
      .values({
        companyId: input.companyId,
        agentId: input.agentId,
        projectId: input.projectId ?? null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5-release-gate",
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: input.costCents,
        occurredAt: input.occurredAt ?? new Date(),
      })
      .returning();

    return event!;
  }

  it.each(["no policy", "healthy policy", "warning policy", "manual company pause", "manual project pause", "orphan budget pause", "recovering run"])(
    "checks %s while another accounting writer holds the company lock",
    async state => {
      const { companyId, agentId, projectId } = await createBudgetFixture();
      if (state === "healthy policy" || state === "warning policy" || state === "recovering run") {
        const [policy] = await db.insert(budgetPolicies).values({ companyId, scopeType: "company", scopeId: companyId,
          windowKind: "calendar_month_utc", amount: 100 }).returning();
        if (state !== "recovering run") await insertCostEvent({ companyId, agentId, costCents: state === "warning policy" ? 80 : 20 });
        if (state === "warning policy") {
          const now = new Date();
          await db.insert(budgetIncidents).values({ companyId, policyId: policy.id, scopeType: "company", scopeId: companyId,
            metric: "billed_cents", windowKind: "calendar_month_utc",
            windowStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
            windowEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
            thresholdType: "soft", amountLimit: 100, amountObserved: 80 });
        }
      }
      if (state === "recovering run") {
        const [issue] = await db.insert(issues).values({ companyId, projectId, title: "Recover accounting" }).returning();
        const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, scopeKind: "issue", issueId: issue.id,
          nativeIssueId: issue.id, runtimeMode: "native", status: "failed", finishedAt: new Date(), costAccountingPending: true }).returning();
        await db.insert(nativeRunFinalizations).values({ companyId, issueId: issue.id, runId: run.id, phase: "observed" });
      }
      if (state === "manual company pause" || state === "orphan budget pause") {
        await db.update(companies).set({ status: "paused", pauseReason: state === "orphan budget pause" ? "budget" : "manual" })
          .where(eq(companies.id, companyId));
      }
      if (state === "manual project pause") {
        await db.update(projects).set({ pausedAt: new Date(), pauseReason: "manual" }).where(eq(projects.id, projectId));
      }

      const reader = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 1 });
      let acquired!: () => void, release!: () => void;
      const lockAcquired = new Promise<void>(resolve => { acquired = resolve; });
      const holdLock = new Promise<void>(resolve => { release = resolve; });
      const writer = db.transaction(async tx => {
        await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
        acquired();
        await holdLock;
      });
      try {
        await Promise.race([lockAcquired, writer]);
        await reader.execute(sql`set lock_timeout = '500ms'`);
        if (state === "recovering run") {
          // Invariant 3: a recovering run's accounting never gates admission.
          await expect(budgetService(reader).getInvocationBlock(companyId, agentId, { projectId })).resolves.toBeNull();
        } else {
          const block = await budgetService(reader).getInvocationBlock(companyId, agentId, { projectId });
          if (state === "manual company pause") {
            expect(block).toMatchObject({ scopeType: "company", scopeId: companyId,
              reason: "Company is paused and cannot start new work." });
          } else if (state === "manual project pause") {
            expect(block).toMatchObject({ scopeType: "project", scopeId: projectId,
              reason: "Project is paused and cannot start new work." });
          } else expect(block).toBeNull(); // includes an orphan budget pause (AGE-11875)
          if (state === "warning policy") {
            expect(await reader.select().from(budgetIncidents).where(eq(budgetIncidents.companyId, companyId)))
              .toMatchObject([{ thresholdType: "soft", status: "open", resolvedAt: null }]);
          }
          if (state === "no policy") {
            await expect(budgetService(reader).evaluateAdmission(companyId, agentId, { projectId }))
              .resolves.toMatchObject({ block: null, policies: [], observations: [] });
          }
        }
      } finally {
        release();
        try { await writer; }
        finally { await reader.$client.end({ timeout: 1 }); }
      }
      if (state === "recovering run") {
        const cancelWorkForScope = vi.fn();
        expect(await budgetService(db, { cancelWorkForScope }).getInvocationBlock(companyId, agentId, { projectId })).toBeNull();
        expect(cancelWorkForScope).not.toHaveBeenCalled();
        expect((await db.select().from(companies).where(eq(companies.id, companyId)))[0])
          .toMatchObject({ status: "active", pauseReason: null });
        expect((await db.select().from(agents).where(eq(agents.id, agentId)))[0])
          .toMatchObject({ status: "active", pauseReason: null });
        expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)))
          .toMatchObject([{ status: "failed", costAccountingPending: true }]);
        expect(await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.companyId, companyId)))
          .toMatchObject([{ phase: "observed", resultId: null }]);
      }
    },
  );

  it("rejects another company's agent or project before allowing a no-policy invocation", async () => {
    const own = await createBudgetFixture();
    const other = await createBudgetFixture();
    const service = budgetService(db);
    await expect(service.getInvocationBlock(own.companyId, other.agentId)).rejects.toThrow("Budget scope not found");
    await expect(service.getInvocationBlock(own.companyId, own.agentId, { projectId: other.projectId }))
      .rejects.toThrow("Budget scope not found");
  });

  it("decides admission from retained company and agent rows like a fresh read", async () => {
    const own = await createBudgetFixture();
    const other = await createBudgetFixture();
    const service = budgetService(db);
    const retained = async (companyId: string, agentId: string) => {
      const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      return { company: { ...company!, companyId: company!.id }, agent: agent! };
    };
    await db.update(companies).set({ status: "paused", pauseReason: "manual", pausedAt: new Date() }).where(eq(companies.id, own.companyId));
    const fresh = await service.getInvocationBlock(own.companyId, own.agentId);
    expect(fresh).toMatchObject({ scopeType: "company", cause: "company_paused" });
    expect(await service.getInvocationBlock(own.companyId, own.agentId,
      { retainedScopeRows: await retained(own.companyId, own.agentId) })).toEqual(fresh);
    // A retained row for another company's agent is ignored, so the boundary still refuses.
    await expect(service.getInvocationBlock(own.companyId, other.agentId,
      { retainedScopeRows: await retained(own.companyId, other.agentId) })).rejects.toThrow("Budget scope not found");
  });

  it("a company budget pause no longer blocks admission, a manual company pause still does", async () => {
    const { companyId, agentId } = await createBudgetFixture();
    const service = budgetService(db);
    await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, companyId));
    expect(await service.getInvocationBlock(companyId, agentId)).toBeNull();
    await db.update(companies).set({ pauseReason: null }).where(eq(companies.id, companyId));
    expect(await service.getInvocationBlock(companyId, agentId)).toMatchObject({
      scopeType: "company",
      scopeId: companyId,
      cause: "company_paused",
      reason: "Company is paused and cannot start new work.",
    });
  });

  it("budget policies no longer hold, pause or raise incidents (provider-credit gate is the only hard stop)", async () => {
    const { companyId, agentId } = await createBudgetFixture();
    const cancelWorkForScope = vi.fn().mockResolvedValue(undefined);
    const service = budgetService(db, { cancelWorkForScope });
    await db.insert(budgetPolicies).values({
      companyId, scopeType: "agent", scopeId: agentId, metric: "billed_cents", windowKind: "lifetime",
      amount: 100, warnPercent: 80, hardStopEnabled: true, notifyEnabled: true, isActive: true,
    });
    await service.evaluateCostEvent(await insertCostEvent({ companyId, agentId, costCents: 125 }));
    await flushBudgetEvaluationWork(db, { companyId });
    expect(await db.select().from(budgetIncidents)).toEqual([]);
    expect(await service.getInvocationBlock(companyId, agentId)).toBeNull();
    const [agent] = await db.select({ status: agents.status, pauseReason: agents.pauseReason }).from(agents);
    expect(agent).toEqual({ status: "active", pauseReason: null });
    expect(cancelWorkForScope).not.toHaveBeenCalled();
  });
});
