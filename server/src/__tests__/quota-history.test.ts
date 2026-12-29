import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createDb, companies, quotaWindowObservations } from "@paperclipai/db";
import { quotaHistory, recordQuotaObservations } from "../services/quota-history.ts";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("AGE-7565 storico percentuali quote Claude/Codex", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const now = new Date("2026-12-05T15:00:00.000Z");
  const claude = { connectionId: randomUUID(), grantId: randomUUID() };
  const claudeOther = { connectionId: randomUUID(), grantId: randomUUID() };
  const codex = { connectionId: randomUUID(), grantId: randomUUID() };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-quota-history-");
    db = createDb(tempDb.connectionString);
  }, 20_000);
  afterEach(async () => { await db.delete(quotaWindowObservations); await db.delete(companies); });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Quote", issuePrefix: `Q${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    return id;
  }
  const w = (label: string, usedPercent: number | null, resetsAt: string | null = "2026-12-06T00:00:00.000Z") => ({ label, usedPercent, resetsAt, valueLabel: null });
  const record = (companyId: string, provider: string, account: typeof claude, observedAt: string, windows: ReturnType<typeof w>[], accountLabel = "Account") =>
    recordQuotaObservations(db, { companyId, provider, ...account, accountLabel, source: "managed-connection", observedAt, windows });

  it("salva letture successive Claude e Codex e restituisce per finestra una serie cronologica di 7 giorni", async () => {
    const companyId = await company();
    await record(companyId, "anthropic", claude, "2026-12-05T10:00:00.000Z", [w("5h", 42), w("7d", 61.5)]);
    await record(companyId, "anthropic", claude, "2026-12-01T10:00:00.000Z", [w("5h", 10), w("7d", 20)]);
    await record(companyId, "openai", codex, "2026-12-03T08:00:00.000Z", [w("5h", 5.5), w("Weekly", 30)]);
    await record(companyId, "openai", codex, "2026-12-04T08:00:00.000Z", [w("5h", 80), w("Weekly", 79.9)]);
    await record(companyId, "anthropic", claude, "2026-11-28T14:59:00.000Z", [w("5h", 99)]); // fuori dai 7 giorni
    // La stessa lettura servita dalla cache non si duplica.
    expect(await record(companyId, "openai", codex, "2026-12-04T08:00:00.000Z", [w("5h", 80)])).toBe(0);

    const history = await quotaHistory(db, companyId, [claude, codex], now);
    expect(history.from).toBe("2026-11-28T15:00:00.000Z");
    expect(history.to).toBe(now.toISOString());
    expect(history.coverage).toEqual({ firstObservedAt: "2026-12-01T10:00:00.000Z", lastObservedAt: "2026-12-05T10:00:00.000Z" });
    const view = history.series.map(s => [s.provider, s.windowLabel, s.points.map(p => [p.observedAt.slice(0, 10), p.usedPercent])]);
    expect(view).toEqual([
      ["anthropic", "5h", [["2026-12-01", 10], ["2026-12-05", 42]]],
      ["anthropic", "7d", [["2026-12-01", 20], ["2026-12-05", 61.5]]],
      ["openai", "5h", [["2026-12-03", 5.5], ["2026-12-04", 80]]],
      ["openai", "Weekly", [["2026-12-03", 30], ["2026-12-04", 79.9]]],
    ]);
    expect(history.series[0]).toMatchObject({ source: "managed-connection", accountLabel: "Account" });
    expect(history.series[0]!.points[0]!.resetsAt).toBe("2026-12-06T00:00:00.000Z");
  });

  it("distingue gli account, esclude percentuali mancanti, altre aziende e account non visibili", async () => {
    const companyId = await company();
    const other = await company();
    await record(companyId, "anthropic", claude, "2026-12-05T10:00:00.000Z", [w("5h", 40), w("Credits", null)], "Primo");
    await record(companyId, "anthropic", claudeOther, "2026-12-05T10:00:00.000Z", [w("5h", 70)], "Secondo");
    await record(companyId, "openai", codex, "2026-12-05T11:00:00.000Z", [w("Credits", null)]);
    await record(other, "anthropic", claude, "2026-12-05T10:00:00.000Z", [w("5h", 99)]);
    expect(await record(companyId, "xai", claude, "2026-12-05T10:00:00.000Z", [w("5h", 1)])).toBe(0);

    const both = await quotaHistory(db, companyId, [claude, claudeOther, codex], now);
    expect(both.series.map(s => [s.accountLabel, s.windowLabel, s.points.map(p => p.usedPercent)])).toEqual([
      ["Primo", "5h", [40]], ["Secondo", "5h", [70]],
    ]);
    expect(new Set(both.series.map(s => s.accountKey)).size).toBe(2);
    expect(both.coverage).toEqual({ firstObservedAt: "2026-12-05T10:00:00.000Z", lastObservedAt: "2026-12-05T10:00:00.000Z" });

    const onlyFirst = await quotaHistory(db, companyId, [claude], now);
    expect(onlyFirst.series.map(s => s.accountLabel)).toEqual(["Primo"]);
    expect(await quotaHistory(db, companyId, [], now)).toMatchObject({ coverage: null, series: [] });
  });
});
