import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents, clipcityAccounts, clipcityBonusRuns, clipcityLedger, clipcityMoneySupply, clipcityPayGrades, companies,
  clipcityItems, clipcityOwnedItems, clipcityShops,
  createDb, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityEconomyService } from "../services/clipcity-economy.js";
import { issueService } from "../services/issues.js";

const companyId = randomUUID();
const otherCompanyId = randomUUID();

describe("T056/T060 FR-034, FR-035, FR-038 economy ledger and salary", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  let economy: ReturnType<typeof clipcityEconomyService>;
  let agentId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-economy-");
    db = createDb(database.connectionString);
    economy = clipcityEconomyService(db);
    await db.insert(companies).values([
      { id: companyId, name: "City economy", issuePrefix: "ECO" },
      { id: otherCompanyId, name: "Other city", issuePrefix: "ECO2" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", role: "developer" }).returning({ id: agents.id });
    agentId = agent!.id;
    await db.insert(clipcityPayGrades).values({ companyId, role: "developer", class: "specialist", ralEur: 36_000, monthlyCoins: 3_000 });
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  it("FR-035 credits a fixed 1/30 daily salary and withholds 12%, independently of tasks", async () => {
    const receipt = await economy.payDaily(companyId, agentId, "2026-12-27");
    expect(receipt).toMatchObject({ gross: 100, tax: 12, net: 88, applied: true });
    expect(await economy.balance(companyId, agentId)).toBe(88);
    const movements = await db.select().from(clipcityLedger).where(eq(clipcityLedger.companyId, companyId));
    expect(movements.filter((m) => m.kind === "salary" && m.accountId !== receipt.bankAccountId)).toHaveLength(1);
    expect(movements.every((m) => m.sourceRef.includes(companyId) && Number.isInteger(m.amountCoins))).toBe(true);
  });

  it("FR-038 is idempotent and keeps bank plus wallets conserved", async () => {
    const before = await db.select().from(clipcityLedger);
    expect(await economy.payDaily(companyId, agentId, "2026-12-27")).toMatchObject({ applied: false });
    expect(await db.select().from(clipcityLedger)).toHaveLength(before.length);
    const accountRows = await db.select().from(clipcityAccounts).where(eq(clipcityAccounts.companyId, companyId));
    expect(accountRows.filter((a) => a.kind === "bank")).toHaveLength(1);
    expect(before.filter((m) => m.companyId === companyId && m.applied).reduce((sum, m) => sum + m.amountCoins, 0)).toBe(0);
  });

  it("FR-037 gives a half-month entry bonus once per hiring event", async () => {
    expect(await economy.entryBonus(companyId, agentId, "hire-1")).toMatchObject({ amount: 1_500, applied: true });
    expect(await economy.entryBonus(companyId, agentId, "hire-1")).toMatchObject({ amount: 1_500, applied: false });
    expect(await economy.balance(companyId, agentId)).toBe(1_588);
  });

  it("FR-034 records charges beyond minus one month but does not apply them", async () => {
    const [other] = await db.insert(agents).values({ companyId, name: "Debtor", role: "developer" }).returning({ id: agents.id });
    const first = await economy.charge(companyId, other!.id, { kind: "rent", amount: 3_000, sourceRef: "rent:2026-12", description: "Rent" });
    const second = await economy.charge(companyId, other!.id, { kind: "rent", amount: 100, sourceRef: "rent:2027-01", description: "Rent" });
    expect(first).toMatchObject({ charged: 3_000, applied: true });
    expect(second).toMatchObject({ charged: 0, applied: false });
    expect(await economy.balance(companyId, other!.id)).toBe(-3_000);
    const rows = await db.select().from(clipcityLedger).where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.kind, "rent")));
    expect(rows.some((m) => !m.applied && m.amountCoins === -100)).toBe(true);
  });

  it("FR-034 cannot read an account across companies", async () => {
    await expect(economy.balance(otherCompanyId, agentId)).rejects.toThrow();
  });

  it("FR-034 lets an agent with a negative wallet check out and close a task", async () => {
    const [debtor] = await db.insert(agents).values({ companyId, name: "Working debtor", role: "developer" })
      .returning({ id: agents.id });
    await economy.charge(companyId, debtor!.id, { kind: "rent", amount: 3_000,
      sourceRef: "debt-for-work", description: "Rent" });
    expect(await economy.balance(companyId, debtor!.id)).toBe(-3_000);
    const service = issueService(db);
    const task = await service.create(companyId, { title: "Work despite debt",
      description: "## Verifica\n- The assigned worker can complete this task while their wallet is negative.",
      status: "todo", priority: "medium", assigneeAgentId: debtor!.id });
    expect(await service.checkout(task.id, debtor!.id, ["todo"], null)).toBeTruthy();
    expect(await service.update(task.id, { status: "done", companyGuard: companyId,
      actorAgentId: debtor!.id })).toMatchObject({ status: "done" });
    expect(await economy.balance(companyId, debtor!.id)).toBe(-3_000);
  });

  it("T058 FR-043 lists shops, then items, then owned items, and buys atomically once", async () => {
    const [shop] = await db.insert(clipcityShops).values({ companyId, name: "Home store", kind: "home" }).returning();
    const [item] = await db.insert(clipcityItems).values({ companyId, shopId: shop!.id, name: "Chair", priceCoins: 200 }).returning();
    expect(await economy.shopList(companyId)).toEqual([expect.objectContaining({ id: shop!.id, name: "Home store" })]);
    expect(await economy.shopItems(companyId, shop!.id)).toEqual([expect.objectContaining({ id: item!.id, priceCoins: 200 })]);
    expect(await economy.buy(companyId, agentId, item!.id, "purchase-1")).toMatchObject({ priceCoins: 200, applied: true });
    expect(await economy.buy(companyId, agentId, item!.id, "purchase-1")).toMatchObject({ priceCoins: 200, applied: false });
    expect(await economy.ownedItems(companyId, agentId)).toEqual([expect.objectContaining({ itemId: item!.id })]);
    expect(await db.select().from(clipcityOwnedItems).where(eq(clipcityOwnedItems.companyId, companyId))).toHaveLength(1);
    expect(await economy.balance(companyId, agentId)).toBe(1_388);
    const statement = await economy.statement(companyId, agentId, new Date("2026-12-27T23:59:00Z"));
    expect(statement.some((line) => line.kind === "shop" && line.merchant === "Home store" && line.agentMessage.toLowerCase().includes("you bought"))).toBe(true);
  });

  it("T058 FR-043 rejects unaffordable purchases without inserting ownership or a charge", async () => {
    const [poor] = await db.insert(agents).values({ companyId, name: "Poor", role: "developer" }).returning({ id: agents.id });
    const [shop] = await db.select().from(clipcityShops).where(eq(clipcityShops.companyId, companyId));
    const [item] = await db.insert(clipcityItems).values({ companyId, shopId: shop!.id, name: "House", priceCoins: 10_000 }).returning();
    await expect(economy.buy(companyId, poor!.id, item!.id, "purchase-poor")).rejects.toThrow(/funds/i);
    expect(await economy.ownedItems(companyId, poor!.id)).toEqual([]);
  });

  it("T060 regulator input counts wallet money and active monthly payroll, excluding the bank", async () => {
    await db.insert(clipcityPayGrades).values({ companyId: otherCompanyId, role: "developer",
      class: "specialist", ralEur: 36_000, monthlyCoins: 3_000 });
    const [active, former] = await db.insert(agents).values([
      { companyId: otherCompanyId, name: "Active worker", role: "developer" },
      { companyId: otherCompanyId, name: "Former worker", role: "developer" },
    ]).returning({ id: agents.id });
    await economy.entryBonus(otherCompanyId, active!.id, "active-hire");
    await economy.entryBonus(otherCompanyId, former!.id, "former-hire");
    await economy.charge(otherCompanyId, active!.id, {
      kind: "rent", amount: 500, sourceRef: "rent:2026-12", description: "Rent",
    });
    await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, former!.id));
    expect(await economy.monthlyInputs(otherCompanyId)).toEqual({
      moneySupplyCoins: 2_500, monthlyPayrollCoins: 3_000,
    });
  });
});

describe("T060 FR-038 monthly regulator", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-city-regulator-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  async function seedWallets(coins: number) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Regulator city", issuePrefix: `R${companyId.slice(0, 5)}` });
    await db.insert(clipcityPayGrades).values({ companyId, role: "developer", class: "specialist",
      ralEur: 36_000, monthlyCoins: 3_000 });
    const workers = await db.insert(agents).values([
      { companyId, name: "Worker A", role: "developer" },
      { companyId, name: "Worker B", role: "developer" },
    ]).returning({ id: agents.id });
    const wallets = await db.insert(clipcityAccounts).values(workers.map((worker) => ({
      companyId, ownerAgentId: worker.id, kind: "agent",
    }))).returning({ id: clipcityAccounts.id });
    const [bank] = await db.insert(clipcityAccounts).values({ companyId, kind: "bank" })
      .returning({ id: clipcityAccounts.id });
    await db.insert(clipcityLedger).values([
      ...wallets.map((wallet, index) => ({ companyId, accountId: wallet.id, kind: "entry_bonus",
        amountCoins: coins, period: "2027-01", sourceRef: `${companyId}:seed:${index}`,
        description: "Opening balance" })),
      { companyId, accountId: bank!.id, kind: "entry_bonus", amountCoins: -2 * coins,
        period: "2027-01", sourceRef: `${companyId}:seed:bank`, description: "Opening balance issued" },
    ]);
    return companyId;
  }

  it("T060 FR-038 stores one monthly snapshot and caps the wealth tax at 10% above two salaries", async () => {
    const companyId = await seedWallets(14_000);
    const economy = clipcityEconomyService(db);
    const first = await economy.regulateMonthly(companyId, "2027-01");
    expect(first).toMatchObject({ applied: true, moneySupplyCoins: 28_000,
      monthlyPayrollCoins: 6_000, fundFactor: 0.3, dividendCoins: 0, taxedCoins: 888 });
    expect(first.wealthTaxRate).toBeCloseTo(1 / 18);
    expect(await economy.regulateMonthly(companyId, "2027-01")).toMatchObject({ applied: false });
    expect(await economy.regulateMonthly(companyId, "2027-02")).toMatchObject({
      applied: true, wealthTaxRate: 0.1, taxedCoins: 1_512,
    });
    const snapshots = await db.select().from(clipcityMoneySupply)
      .where(eq(clipcityMoneySupply.companyId, companyId));
    expect(snapshots).toHaveLength(2);
    const taxes = await db.select().from(clipcityLedger)
      .where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.kind, "wealth_tax")));
    expect(taxes.reduce((sum, row) => sum + row.amountCoins, 0)).toBe(0);
    expect(taxes.filter((row) => row.amountCoins < 0)).toHaveLength(4);
  });

  it("T060 FR-038 issues an equal dividend below 0.6 of the three-payroll target", async () => {
    const companyId = await seedWallets(1_500);
    const result = await clipcityEconomyService(db).regulateMonthly(companyId, "2027-01");
    expect(result).toMatchObject({ applied: true, moneySupplyCoins: 3_000,
      monthlyPayrollCoins: 6_000, wealthTaxRate: 0, fundFactor: 1,
      dividendCoins: 1_875, paidDividends: 2 });
    const dividends = await db.select().from(clipcityLedger)
      .where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.kind, "dividend")));
    expect(dividends.filter((row) => row.amountCoins > 0).map((row) => row.amountCoins))
      .toEqual([1_875, 1_875]);
    expect(dividends.reduce((sum, row) => sum + row.amountCoins, 0)).toBe(0);
  });

  it("T060 FR-036 pays a closed 15% bonus pool at M+2 with 12% tax and idempotent ledger entries", async () => {
    const companyId = await seedWallets(0);
    const economy = clipcityEconomyService(db);
    await economy.regulateMonthly(companyId, "2027-01");
    const workers = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId));
    const performance = workers.map((worker) => ({ agentId: worker.id, p: 1 }));
    await expect(economy.payMonthlyBonus(companyId, "2027-01", "2027-02-01", performance))
      .rejects.toThrow(/M\+2/);
    expect(await economy.payMonthlyBonus(companyId, "2027-01", "2027-03-01", performance))
      .toMatchObject({ applied: true, fundCoins: 900, grossPaidCoins: 900,
        taxCoins: 108, recipients: 2 });
    expect(await economy.payMonthlyBonus(companyId, "2027-01", "2027-03-01", performance))
      .toMatchObject({ applied: false });
    const runs = await db.select().from(clipcityBonusRuns)
      .where(eq(clipcityBonusRuns.companyId, companyId));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ month: "2027-01", fundCoins: 900 });
    const entries = await db.select().from(clipcityLedger)
      .where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityLedger.period, "2027-03")));
    expect(entries.filter((row) => row.kind === "bonus_pool" && row.amountCoins > 0)
      .map((row) => row.amountCoins)).toEqual([450, 450]);
    expect(entries.filter((row) => row.kind === "tax" && row.amountCoins < 0)
      .map((row) => row.amountCoins)).toEqual([-54, -54]);
    expect(entries.reduce((sum, row) => sum + row.amountCoins, 0)).toBe(0);
  });

  it("T060 FR-036 caps one agent's bonus at 30% of monthly base even with all P", async () => {
    const companyId = await seedWallets(0);
    const [third] = await db.insert(agents).values({ companyId, name: "Worker C", role: "developer" })
      .returning({ id: agents.id });
    await db.insert(clipcityAccounts).values({ companyId, ownerAgentId: third!.id, kind: "agent" });
    const economy = clipcityEconomyService(db);
    await economy.regulateMonthly(companyId, "2027-01");
    const workers = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId));
    const performance = workers.map((worker, index) => ({ agentId: worker.id, p: index === 0 ? 2 : 0 }));
    expect(await economy.payMonthlyBonus(companyId, "2027-01", "2027-03-01", performance))
      .toMatchObject({ fundCoins: 1_350, grossPaidCoins: 900, recipients: 1 });
  });
});

describe("T056 SC-009 wallet independence invariant", () => {
  it("checkout, run and task closure entry points have no wallet reads or economy imports", () => {
    for (const path of ["../routes/issues.ts", "../services/heartbeat.ts", "../services/heartbeat/issue-context.ts"]) {
      let source: string;
      try { source = readFileSync(new URL(path, import.meta.url), "utf8"); }
      catch { continue; }
      expect(source, path).not.toMatch(/clipcity(?:Accounts|Ledger|Economy)|clipcity-economy|\.balance\(/i);
    }
  });
});
