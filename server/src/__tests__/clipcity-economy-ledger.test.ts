import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents, clipcityAccounts, clipcityLedger, clipcityPayGrades, companies,
  clipcityItems, clipcityOwnedItems, clipcityShops,
  createDb, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityEconomyService } from "../services/clipcity-economy.js";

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
