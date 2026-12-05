import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, isNotNull, lte } from "drizzle-orm";
import { createDb, companies, agents, costEvents, heartbeatRuns } from "@paperclipai/db";
import { costService } from "../services/costs.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("AGE-7560 subscription usage trend (7 days, ledger)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const now = new Date("2026-12-05T15:00:00.000Z");

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-subscription-trend-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterEach(async () => {
    await db.delete(costEvents); await db.delete(heartbeatRuns); await db.delete(agents); await db.delete(companies);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedCompany() {
    const companyId = randomUUID(); const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Trend", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "A", role: "engineer", status: "active", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, agentId };
  }
  async function run(companyId: string, agentId: string) {
    const id = randomUUID(); await db.insert(heartbeatRuns).values({ id, companyId, agentId }); return id;
  }

  it("returns seven UTC days x Anthropic/OpenAI with subscription-only totals matching the ledger", async () => {
    const { companyId, agentId } = await seedCompany();
    const other = await seedCompany();
    const [r1, r2, r3, r4] = [await run(companyId, agentId), await run(companyId, agentId), await run(companyId, agentId), await run(companyId, agentId)];
    const otherRun = await run(other.companyId, other.agentId);
    const base = { agentId, costCents: 0, costStatus: "unpriced" as const };
    const t = (iso: string) => new Date(iso);
    await db.insert(costEvents).values(([
      // today, anthropic: two events on same run + one on another run -> runCount 2
      { ...base, companyId, heartbeatRunId: r1, provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-opus-5-5", inputTokens: 100, cachedInputTokens: 1000, outputTokens: 10, occurredAt: t("2026-12-05T09:00:00Z") },
      { ...base, companyId, heartbeatRunId: r1, provider: "anthropic", biller: "anthropic", billingType: "subscription_overage", model: "claude-opus-5-5", inputTokens: 50, cachedInputTokens: 500, outputTokens: 5, occurredAt: t("2026-12-05T10:00:00Z") },
      { ...base, companyId, heartbeatRunId: r2, provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-sonnet-5-5", inputTokens: 7, cachedInputTokens: 0, outputTokens: 3, occurredAt: t("2026-12-05T00:00:00Z") },
      // 6 days ago (first day of window), openai/codex
      { ...base, companyId, heartbeatRunId: r3, provider: "openai", biller: "chatgpt", billingType: "subscription_included", model: "gpt-5.6", inputTokens: 200, cachedInputTokens: 2000, outputTokens: 20, occurredAt: t("2026-11-29T00:00:00Z") },
      // excluded: metered API, unknown billing, other provider, other company, before window, after now
      { ...base, companyId, heartbeatRunId: r4, provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "claude-opus-5-5", inputTokens: 9999, cachedInputTokens: 9999, outputTokens: 9999, costCents: 5, occurredAt: t("2026-12-05T09:00:00Z") },
      { ...base, companyId, heartbeatRunId: r4, provider: "openai", biller: "openai", billingType: "unknown", model: "gpt-5.6", inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999, occurredAt: t("2026-12-04T09:00:00Z") },
      { ...base, companyId, heartbeatRunId: r4, provider: "google", biller: "google", billingType: "subscription_included", model: "gemini", inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999, occurredAt: t("2026-12-04T09:00:00Z") },
      { ...base, agentId: other.agentId, companyId: other.companyId, heartbeatRunId: otherRun, provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-opus-5-5", inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999, occurredAt: t("2026-12-05T09:00:00Z") },
      { ...base, companyId, heartbeatRunId: r4, provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-opus-5-5", inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999, occurredAt: t("2026-11-28T23:59:59Z") },
      { ...base, companyId, heartbeatRunId: r4, provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-opus-5-5", inputTokens: 9999, cachedInputTokens: 0, outputTokens: 9999, occurredAt: t("2026-12-05T16:00:00Z") },
    ] as Array<typeof costEvents.$inferInsert>).map((row) => ({ ...row, receiptHash: randomUUID() })));

    const trend = await costService(db).subscriptionTrend(companyId, now);

    expect(trend.days.map((d) => d.date)).toEqual(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]);
    expect(trend.from).toBe("2026-11-29T00:00:00.000Z");
    expect(trend.to).toBe(now.toISOString());
    for (const day of trend.days) expect(day.providers.map((p) => p.provider)).toEqual(["anthropic", "openai"]);
    const today = trend.days[6]!.providers;
    expect(today[0]).toEqual({ provider: "anthropic", inputTokens: 157, cachedInputTokens: 1500, outputTokens: 18, runCount: 2 });
    expect(today[1]).toEqual({ provider: "openai", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0 });
    expect(trend.days[0]!.providers[1]).toEqual({ provider: "openai", inputTokens: 200, cachedInputTokens: 2000, outputTokens: 20, runCount: 1 });
    expect(trend.days[5]!.providers.every((p) => p.inputTokens === 0 && p.runCount === 0)).toBe(true);

    // Totals comparable to the ledger read directly with the same filters.
    const ledger = await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId),
      inArray(costEvents.billingType, ["subscription_included", "subscription_overage"]),
      inArray(costEvents.provider, ["anthropic", "openai"]),
      isNotNull(costEvents.heartbeatRunId),
      gte(costEvents.occurredAt, new Date("2026-11-29T00:00:00Z")), lte(costEvents.occurredAt, now),
    ));
    const sum = (k: "inputTokens" | "cachedInputTokens" | "outputTokens") => trend.days.flatMap((d) => d.providers).reduce((acc, p) => acc + p[k], 0);
    expect(sum("inputTokens")).toBe(ledger.reduce((a, e) => a + e.inputTokens, 0));
    expect(sum("cachedInputTokens")).toBe(ledger.reduce((a, e) => a + e.cachedInputTokens, 0));
    expect(sum("outputTokens")).toBe(ledger.reduce((a, e) => a + e.outputTokens, 0));
  });

  it("excludes subscription events that are not attached to a heartbeat run", async () => {
    const { companyId, agentId } = await seedCompany();
    const r1 = await run(companyId, agentId);
    const base = { companyId, agentId, costCents: 0, costStatus: "unpriced" as const, provider: "anthropic", biller: "anthropic", billingType: "subscription_included" as const, model: "claude-opus-5-5", cachedInputTokens: 0 };
    await db.insert(costEvents).values(([
      { ...base, heartbeatRunId: null, inputTokens: 123, outputTokens: 7, occurredAt: new Date("2026-12-05T09:00:00Z") },
      { ...base, heartbeatRunId: r1, inputTokens: 10, outputTokens: 2, occurredAt: new Date("2026-12-05T10:00:00Z") },
    ] as Array<typeof costEvents.$inferInsert>).map((row) => ({ ...row, receiptHash: randomUUID() })));

    const trend = await costService(db).subscriptionTrend(companyId, now);

    expect(trend.days[6]!.providers[0]).toEqual({ provider: "anthropic", inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, runCount: 1 });
  });

  it("returns seven zero days for a company without subscription events", async () => {
    const { companyId } = await seedCompany();
    const trend = await costService(db).subscriptionTrend(companyId, now);
    expect(trend.days).toHaveLength(7);
    expect(trend.days.flatMap((d) => d.providers).every((p) => p.runCount === 0 && p.outputTokens === 0)).toBe(true);
  });
});
