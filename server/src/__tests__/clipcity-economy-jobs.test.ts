import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, clipcityLedger, clipcityPayGrades, companies, createDb,
  startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { clipcityEconomyService } from "../services/clipcity-economy.js";
import { CHARGE_SCHEDULES, clipcityEconomyJobs } from "../services/clipcity-economy-jobs.js";

const companyId = randomUUID();

describe("T057 FR-041/FR-042 scheduled living charges", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-food-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "City food", issuePrefix: "FOO" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", role: "developer" }).returning({ id: agents.id });
    agentId = agent!.id;
    await db.insert(clipcityPayGrades).values({ companyId, role: "developer", class: "specialist", ralEur: 36_000, monthlyCoins: 3_000 });
    await clipcityEconomyService(db).entryBonus(companyId, agentId, "hire-food");
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  it("FR-042 declares exactly three Europe/Rome food jobs and rent on day one at 00:10", () => {
    expect(CHARGE_SCHEDULES).toEqual({
      breakfast: { cron: "30 7 * * *", timezone: "Europe/Rome" },
      lunch: { cron: "30 12 * * *", timezone: "Europe/Rome" },
      dinner: { cron: "30 19 * * *", timezone: "Europe/Rome" },
      rent: { cron: "10 0 1 * *", timezone: "Europe/Rome" },
    });
  });

  it("FR-042 runs food 3 times and rent on day one without an agent run, with idempotent origin refs", async () => {
    const jobs = clipcityEconomyJobs(db);
    const jan1Rent = new Date("2026-12-31T23:10:00Z");
    expect(await jobs.runRent(companyId, jan1Rent, { monthlyRentCoins: 833 })).toMatchObject({ chargedAgents: 1 });
    expect(await jobs.runRent(companyId, jan1Rent, { monthlyRentCoins: 833 })).toMatchObject({ chargedAgents: 0 });
    const slots = [
      ["breakfast", "2027-01-01T06:30:00Z"],
      ["lunch", "2027-01-01T11:30:00Z"],
      ["dinner", "2027-01-01T18:30:00Z"],
    ] as const;
    for (const [slot, instant] of slots) {
      const at = new Date(instant);
      expect(await jobs.runFood(companyId, slot, at, { dailyFoodCoins: 19 })).toMatchObject({ chargedAgents: 1 });
      expect(await jobs.runFood(companyId, slot, at, { dailyFoodCoins: 19 })).toMatchObject({ chargedAgents: 0 });
    }
    const charges = await db.select().from(clipcityLedger).where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.period, "2027-01")));
    expect(charges.filter((row) => row.kind === "food" && row.amountCoins < 0)).toHaveLength(3);
    expect(charges.filter((row) => row.kind === "rent" && row.amountCoins < 0)).toHaveLength(1);
    expect(charges.filter((row) => row.kind === "rent").every((row) => row.period === "2027-01")).toBe(true);
  });

  it("FR-041 shows the last 30 days as card purchases and tells the agent they bought them", async () => {
    const lines = await clipcityEconomyService(db).statement(companyId, agentId, new Date("2027-01-02T00:00:00Z"));
    expect(lines.filter((line) => ["food", "rent"].includes(line.kind))).toHaveLength(4);
    expect(lines.filter((line) => ["food", "rent"].includes(line.kind)).every((line) =>
      line.merchant && line.displayDescription.includes("Card purchase")
      && line.agentMessage.toLowerCase().includes("you bought") && line.agentMessage.includes("card"))).toBe(true);
  });
});
