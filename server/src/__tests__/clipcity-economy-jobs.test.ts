import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, clipcityBuildingStates, clipcityCities, clipcityLedger, clipcityObjects, clipcityParams, clipcityPayGrades, companies, createDb, issues,
  startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { clipcityEconomyService } from "../services/clipcity-economy.js";
import { CHARGE_SCHEDULES, clipcityEconomyJobs } from "../services/clipcity-economy-jobs.js";
import { registerClipcityEconomyWork } from "../services/clipcity-economy-scheduler.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";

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

  it("T058 FR-043 charges disk bills only when per-agent disk bytes are present", async () => {
    const [city] = await db.insert(clipcityCities).values({ companyId, seed: "bill", gridCols: 20, gridRows: 20 }).returning();
    const [office] = await db.insert(clipcityObjects).values({ companyId, cityId: city!.id, kind: "office",
      entityType: "agent", entityId: agentId, zone: "offices", anchorCol: 2, anchorRow: 2,
      width: 1, depth: 1, spriteKey: "office" }).returning();
    await db.insert(clipcityBuildingStates).values({ companyId, objectId: office!.id, stateVersion: 1,
      activity: "idle", diskBytes: null, computedAt: new Date("2027-01-01T00:00:00Z") });
    const jobs = clipcityEconomyJobs(db);
    expect(await jobs.runDiskBills(companyId, "2027-01", { coinsPerGiB: 28 })).toMatchObject({ chargedAgents: 0 });
    await db.update(clipcityBuildingStates).set({ diskBytes: 2 * 1024 ** 3 }).where(eq(clipcityBuildingStates.objectId, office!.id));
    expect(await jobs.runDiskBills(companyId, "2027-01", { coinsPerGiB: 28 })).toMatchObject({ chargedAgents: 1 });
    expect(await jobs.runDiskBills(companyId, "2027-01", { coinsPerGiB: 28 })).toMatchObject({ chargedAgents: 0 });
    const bills = await db.select().from(clipcityLedger).where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.kind, "bill")));
    expect(bills.filter((bill) => bill.amountCoins < 0)).toEqual([expect.objectContaining({ amountCoins: -56 })]);
  });

  it("T058 FR-043 assigns one wealth-management task only to an idle agent without open work", async () => {
    const jobs = clipcityEconomyJobs(db);
    expect(await jobs.assignWealthTasks(companyId, "2027-01-02")).toMatchObject({ createdTasks: 1 });
    expect(await jobs.assignWealthTasks(companyId, "2027-01-02")).toMatchObject({ createdTasks: 0 });
    const tasks = await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.assigneeAgentId, agentId)));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: "gestione del patrimonio", status: "todo", originKind: "clipcity_wealth" });
    expect(tasks[0]?.description).toContain("shop_list");
    expect(tasks[0]?.description).toContain("## Verifica");
  });

  it("T060 pays active agents daily without an agent run and is idempotent", async () => {
    const jobs = clipcityEconomyJobs(db);
    expect(await jobs.runDailyPay(companyId, "2027-01-03")).toMatchObject({ paidAgents: 1 });
    expect(await jobs.runDailyPay(companyId, "2027-01-03")).toMatchObject({ paidAgents: 0 });
    const salaries = await db.select().from(clipcityLedger).where(and(eq(clipcityLedger.companyId, companyId),
      eq(clipcityLedger.kind, "salary"), eq(clipcityLedger.period, "2027-01")));
    expect(salaries.filter((row) => row.amountCoins > 0)).toEqual([expect.objectContaining({ amountCoins: 100 })]);
  });

  it("T060 FR-038 runs the monthly regulator once for a company", async () => {
    const jobs = clipcityEconomyJobs(db);
    expect(await jobs.runMonthlyRegulator(companyId, "2027-01"))
      .toMatchObject({ applied: true, monthlyPayrollCoins: 3_000 });
    expect(await jobs.runMonthlyRegulator(companyId, "2027-01"))
      .toMatchObject({ applied: false });
  });

  it("T057 excludes terminated agents from scheduled living charges", async () => {
    await db.insert(agents).values({ companyId, name: "Former worker", role: "developer",
      status: "terminated", lifecycleState: "terminated" });
    const jobs = clipcityEconomyJobs(db);
    expect(await jobs.runFood(companyId, "breakfast", new Date("2027-01-03T06:30:00Z"),
      { dailyFoodCoins: 19 })).toMatchObject({ chargedAgents: 1 });
  });

  it("FR-038/FR-042/FR-043 runs due salary and food through the registered scheduler without an agent run", async () => {
    await db.insert(clipcityParams).values({ companyId, key: "daily_food_coins", valueJson: 19, updatedBy: "test" });
    const now = new Date("2027-01-04T06:31:00Z");
    let task: { run: (signal: AbortSignal) => Promise<unknown>; nextRunAt: () => number | null } | undefined;
    let queue: string | undefined;
    const coordinator = { register: (name: string, value: typeof task) => {
      queue = name; task = value;
      return { ready: Promise.resolve(), wake: () => {}, stop: async () => {} };
    } } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
    registerClipcityEconomyWork(db, coordinator, async () => { throw new Error("No historical bonus"); }, () => now);
    expect(queue).toBe(DELIVERY_QUEUES.clipcityEconomy);
    expect(new Date(task!.nextRunAt()!).toISOString()).toBe("2027-01-04T11:30:00.000Z");
    await task!.run(new AbortController().signal);
    expect(new Date(task!.nextRunAt()!).toISOString()).toBe("2027-01-04T11:30:00.000Z");
    const movements = await db.select().from(clipcityLedger).where(eq(clipcityLedger.companyId, companyId));
    expect(movements.some((line) => line.sourceRef.includes("salary:2027-01-04:agent"))).toBe(true);
    expect(movements.some((line) => line.sourceRef.includes("food:2027-01-04:breakfast:agent"))).toBe(true);
  });
});
