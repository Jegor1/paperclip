import { and, desc, eq, gte, isNull, lt, lte, ne, sql } from "drizzle-orm";
import {
  agents, clipcityAccounts, clipcityBonusRuns, clipcityItems, clipcityLedger, clipcityMoneySupply, clipcityOwnedItems,
  clipcityPayGrades, clipcityShops, type Db,
} from "@paperclipai/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Db | Tx;
type ChargeKind = "food" | "rent" | "bill" | "fine_paid" | "shop" | "lawyer" | "wealth_tax";

/** These rows are simulation money. They are never consulted by task checkout, execution or closure. */
export function clipcityEconomyService(db: Db) {
  const lockCompany = (tx: Tx, companyId: string) =>
    tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`city-economy:${companyId}`}, 0))`);

  async function agentAndGrade(reader: Reader, companyId: string, agentId: string) {
    const [agent] = await reader.select({ role: agents.role }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).limit(1);
    if (!agent) throw new Error("Agent is not in this company");
    const [grade] = await reader.select().from(clipcityPayGrades)
      .where(and(eq(clipcityPayGrades.companyId, companyId), eq(clipcityPayGrades.role, agent.role))).limit(1);
    if (!grade) throw new Error(`Missing pay grade for role ${agent.role}`);
    return grade;
  }

  async function account(reader: Reader, companyId: string, agentId: string) {
    const [row] = await reader.select().from(clipcityAccounts)
      .where(and(eq(clipcityAccounts.companyId, companyId), eq(clipcityAccounts.ownerAgentId, agentId),
        eq(clipcityAccounts.kind, "agent"), isNull(clipcityAccounts.closedAt))).limit(1);
    return row;
  }

  async function agentAccount(tx: Tx, companyId: string, agentId: string) {
    await agentAndGrade(tx, companyId, agentId);
    const existing = await account(tx, companyId, agentId);
    if (existing) return existing;
    const [created] = await tx.insert(clipcityAccounts).values({ companyId, ownerAgentId: agentId, kind: "agent" }).returning();
    return created!;
  }

  async function bankAccount(tx: Tx, companyId: string) {
    const [existing] = await tx.select().from(clipcityAccounts)
      .where(and(eq(clipcityAccounts.companyId, companyId), eq(clipcityAccounts.kind, "bank"), isNull(clipcityAccounts.closedAt))).limit(1);
    if (existing) return existing;
    const [created] = await tx.insert(clipcityAccounts).values({ companyId, kind: "bank" }).returning();
    return created!;
  }

  async function accountBalance(reader: Reader, accountId: string): Promise<number> {
    const [row] = await reader.select({ total: sql<string>`coalesce(sum(${clipcityLedger.amountCoins}), 0)` })
      .from(clipcityLedger).where(and(eq(clipcityLedger.accountId, accountId), eq(clipcityLedger.applied, true)));
    return Number(row?.total ?? 0);
  }

  function validAmount(amount: number) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Amount must be a nonnegative integer");
  }

  function validDay(day: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
      throw new Error("Expected a calendar day YYYY-MM-DD");
    }
  }

  async function movement(tx: Tx, values: {
    companyId: string; accountId: string; kind: string; amountCoins: number; applied?: boolean;
    period: string; sourceRef: string; description: string; merchant?: string | null; occurredAt?: Date;
  }) {
    if (!Number.isSafeInteger(values.amountCoins)) throw new Error("Ledger amounts must be integers");
    const [row] = await tx.insert(clipcityLedger).values({
      ...values, applied: values.applied ?? true, merchant: values.merchant ?? null,
    }).onConflictDoNothing({ target: [clipcityLedger.kind, clipcityLedger.sourceRef] }).returning();
    return row;
  }

  async function balance(companyId: string, agentId: string) {
    await agentAndGrade(db, companyId, agentId);
    const current = await account(db, companyId, agentId);
    return current ? accountBalance(db, current.id) : 0;
  }

  /** Inputs for the monthly regulator; its policy calculation lives in the city economy package. */
  async function monthlyInputs(companyId: string, reader: Reader = db) {
    const [supply] = await reader.select({ total: sql<string>`coalesce(sum(${clipcityLedger.amountCoins}), 0)` })
      .from(clipcityLedger).innerJoin(clipcityAccounts, eq(clipcityLedger.accountId, clipcityAccounts.id))
      .where(and(eq(clipcityLedger.companyId, companyId), eq(clipcityAccounts.companyId, companyId),
        eq(clipcityAccounts.kind, "agent"), isNull(clipcityAccounts.closedAt), eq(clipcityLedger.applied, true)));
    const [payroll] = await reader.select({ total: sql<string>`coalesce(sum(${clipcityPayGrades.monthlyCoins}), 0)` })
      .from(agents).innerJoin(clipcityPayGrades, and(eq(clipcityPayGrades.companyId, agents.companyId),
        eq(clipcityPayGrades.role, agents.role)))
      .where(and(eq(agents.companyId, companyId), eq(agents.lifecycleState, "ready"),
        ne(agents.status, "terminated")));
    const moneySupplyCoins = Number(supply?.total ?? 0);
    const monthlyPayrollCoins = Number(payroll?.total ?? 0);
    if (!Number.isSafeInteger(moneySupplyCoins) || !Number.isSafeInteger(monthlyPayrollCoins)) {
      throw new Error("Monthly economy inputs exceed safe integer range");
    }
    return { moneySupplyCoins, monthlyPayrollCoins };
  }

  /** Monthly snapshot and balanced regulator entries. The bank never constrains issuance. */
  async function regulateMonthly(companyId: string, month: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Expected month YYYY-MM");
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const [existing] = await tx.select().from(clipcityMoneySupply)
        .where(and(eq(clipcityMoneySupply.companyId, companyId), eq(clipcityMoneySupply.month, month))).limit(1);
      if (existing) return {
        applied: false, moneySupplyCoins: existing.supplyCoins, monthlyPayrollCoins: existing.payrollCoins,
        ratio: existing.ratio, wealthTaxRate: existing.wealthTaxRate,
        fundFactor: existing.fundFactor, dividendCoins: existing.dividendCoins,
        taxedCoins: 0, paidDividends: 0,
      };

      const { moneySupplyCoins, monthlyPayrollCoins } = await monthlyInputs(companyId, tx);
      const target = 3 * monthlyPayrollCoins;
      const ratio = target > 0 ? moneySupplyCoins / target : 0;
      const [previous] = await tx.select({ wealthTaxRate: clipcityMoneySupply.wealthTaxRate })
        .from(clipcityMoneySupply)
        .where(and(eq(clipcityMoneySupply.companyId, companyId), lt(clipcityMoneySupply.month, month)))
        .orderBy(desc(clipcityMoneySupply.month)).limit(1);
      const wealthTaxRate = Math.max(0, Math.min(0.1,
        (previous?.wealthTaxRate ?? 0) + 0.1 * (ratio - 1)));
      const fundFactor = ratio > 1.2 ? Math.max(0.3, 1 - 2 * (ratio - 1.2)) : 1;
      const active = await tx.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.lifecycleState, "ready"),
          ne(agents.status, "terminated")));
      const dividendCoins = target > 0 && ratio < 0.6 && active.length > 0
        ? Math.max(0, Math.floor((target - moneySupplyCoins) / 4 / active.length)) : 0;
      if (![ratio, wealthTaxRate, fundFactor].every(Number.isFinite)
        || !Number.isSafeInteger(dividendCoins)) throw new Error("Invalid monthly regulator result");
      await tx.insert(clipcityMoneySupply).values({ companyId, month,
        supplyCoins: moneySupplyCoins, payrollCoins: monthlyPayrollCoins, ratio,
        wealthTaxRate, fundFactor, dividendCoins });

      const bank = await bankAccount(tx, companyId);
      let taxedCoins = 0;
      let paidDividends = 0;
      for (const agent of active) {
        const grade = await agentAndGrade(tx, companyId, agent.id);
        const wallet = await agentAccount(tx, companyId, agent.id);
        const current = await accountBalance(tx, wallet.id);
        const tax = Math.round(Math.max(0, current - 2 * grade.monthlyCoins) * wealthTaxRate);
        if (tax > 0) {
          const base = `${companyId}:${agent.id}:regulator:${month}:wealth`;
          await movement(tx, { companyId, accountId: wallet.id, kind: "wealth_tax", amountCoins: -tax,
            period: month, sourceRef: `${base}:agent`, description: "Monthly wealth tax" });
          await movement(tx, { companyId, accountId: bank.id, kind: "wealth_tax", amountCoins: tax,
            period: month, sourceRef: `${base}:bank`, description: "Monthly wealth tax received" });
          taxedCoins += tax;
        }
        if (dividendCoins > 0) {
          const base = `${companyId}:${agent.id}:regulator:${month}:dividend`;
          await movement(tx, { companyId, accountId: wallet.id, kind: "dividend", amountCoins: dividendCoins,
            period: month, sourceRef: `${base}:agent`, description: "Equal monthly dividend" });
          await movement(tx, { companyId, accountId: bank.id, kind: "dividend", amountCoins: -dividendCoins,
            period: month, sourceRef: `${base}:bank`, description: "Monthly dividend issued" });
          paidDividends++;
        }
      }
      return { applied: true, moneySupplyCoins, monthlyPayrollCoins, ratio,
        wealthTaxRate, fundFactor, dividendCoins, taxedCoins, paidDividends };
    });
  }

  /** Persists the pure economy package's performance scores as one closed monthly payout. */
  async function payMonthlyBonus(companyId: string, earnedMonth: string, payoutDay: string,
    performance: { agentId: string; p: number }[]) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(earnedMonth)) throw new Error("Expected earned month YYYY-MM");
    const [year, monthNumber] = earnedMonth.split("-").map(Number);
    const dueDay = new Date(Date.UTC(year!, monthNumber! + 1, 1)).toISOString().slice(0, 10);
    if (payoutDay !== dueDay) throw new Error(`Monthly bonus must be paid at M+2 on ${dueDay}`);
    const ids = new Set(performance.map((score) => score.agentId));
    if (ids.size !== performance.length || performance.some((score) =>
      !Number.isFinite(score.p) || score.p < 0 || score.p > 2)) {
      throw new Error("Invalid monthly performance scores");
    }
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const [existing] = await tx.select({ fundCoins: clipcityBonusRuns.fundCoins })
        .from(clipcityBonusRuns).where(and(eq(clipcityBonusRuns.companyId, companyId),
          eq(clipcityBonusRuns.month, earnedMonth))).limit(1);
      if (existing) return { applied: false, fundCoins: existing.fundCoins,
        grossPaidCoins: 0, taxCoins: 0, recipients: 0 };
      const [snapshot] = await tx.select({ payrollCoins: clipcityMoneySupply.payrollCoins,
        fundFactor: clipcityMoneySupply.fundFactor }).from(clipcityMoneySupply)
        .where(and(eq(clipcityMoneySupply.companyId, companyId),
          eq(clipcityMoneySupply.month, earnedMonth))).limit(1);
      if (!snapshot) throw new Error("Missing earned-month regulator snapshot");
      const fundCoins = Math.round(snapshot.payrollCoins * 0.15 * snapshot.fundFactor);
      if (!Number.isSafeInteger(fundCoins) || fundCoins < 0) throw new Error("Invalid monthly bonus fund");
      const graded = [] as { agentId: string; p: number; base: number }[];
      for (const score of performance) {
        const grade = await agentAndGrade(tx, companyId, score.agentId);
        graded.push({ agentId: score.agentId, p: score.p, base: grade.monthlyCoins });
      }
      const weightedSum = graded.reduce((sum, score) => sum + score.base * score.p, 0);
      const performanceSum = graded.reduce((sum, score) => sum + score.p, 0);
      const awards = graded.map((score) => {
        const share = weightedSum > 0 && performanceSum > 0
          ? 0.5 * score.base * score.p / weightedSum + 0.5 * score.p / performanceSum : 0;
        const cap = Math.round(score.base * 0.3);
        return { agentId: score.agentId, gross: Math.min(Math.round(fundCoins * share), cap) };
      });
      let grossPaidCoins = 0;
      let taxCoins = 0;
      let recipients = 0;
      const bank = await bankAccount(tx, companyId);
      const payoutMonth = payoutDay.slice(0, 7);
      for (const award of awards) {
        const gross = Math.min(award.gross, fundCoins - grossPaidCoins);
        if (gross <= 0) continue;
        const wallet = await agentAccount(tx, companyId, award.agentId);
        const tax = Math.round(gross * 0.12);
        const base = `${companyId}:${award.agentId}:bonus:${earnedMonth}`;
        await movement(tx, { companyId, accountId: wallet.id, kind: "bonus_pool", amountCoins: gross,
          period: payoutMonth, sourceRef: `${base}:agent`, description: `Monthly bonus for ${earnedMonth}` });
        await movement(tx, { companyId, accountId: bank.id, kind: "bonus_pool", amountCoins: -gross,
          period: payoutMonth, sourceRef: `${base}:bank`, description: `Monthly bonus issued for ${earnedMonth}` });
        await movement(tx, { companyId, accountId: wallet.id, kind: "tax", amountCoins: -tax,
          period: payoutMonth, sourceRef: `${base}:tax-agent`, description: "Monthly bonus tax" });
        await movement(tx, { companyId, accountId: bank.id, kind: "tax", amountCoins: tax,
          period: payoutMonth, sourceRef: `${base}:tax-bank`, description: "Monthly bonus tax received" });
        grossPaidCoins += gross;
        taxCoins += tax;
        recipients++;
      }
      await tx.insert(clipcityBonusRuns).values({ companyId, month: earnedMonth,
        fundCoins, pJson: performance, paidAt: new Date(`${payoutDay}T00:00:00Z`) });
      return { applied: true, fundCoins, grossPaidCoins, taxCoins, recipients };
    });
  }

  async function payDaily(companyId: string, agentId: string, day: string) {
    validDay(day);
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const grade = await agentAndGrade(tx, companyId, agentId);
      const wallet = await agentAccount(tx, companyId, agentId);
      const bank = await bankAccount(tx, companyId);
      const gross = Math.round(grade.monthlyCoins / 30);
      const tax = Math.round(gross * 0.12);
      const base = `${companyId}:${agentId}:salary:${day}`;
      const first = await movement(tx, { companyId, accountId: wallet.id, kind: "salary", amountCoins: gross,
        period: day.slice(0, 7), sourceRef: `${base}:agent`, description: "Daily salary" });
      if (!first) return { gross, tax, net: gross - tax, applied: false, bankAccountId: bank.id };
      await movement(tx, { companyId, accountId: bank.id, kind: "salary", amountCoins: -gross,
        period: day.slice(0, 7), sourceRef: `${base}:bank`, description: "Daily salary issued" });
      await movement(tx, { companyId, accountId: wallet.id, kind: "tax", amountCoins: -tax,
        period: day.slice(0, 7), sourceRef: `${base}:tax-agent`, description: "Salary tax" });
      await movement(tx, { companyId, accountId: bank.id, kind: "tax", amountCoins: tax,
        period: day.slice(0, 7), sourceRef: `${base}:tax-bank`, description: "Salary tax received" });
      return { gross, tax, net: gross - tax, applied: true, bankAccountId: bank.id };
    });
  }

  async function entryBonus(companyId: string, agentId: string, hiringEventId: string) {
    if (!hiringEventId) throw new Error("Hiring event ID is required");
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const grade = await agentAndGrade(tx, companyId, agentId);
      const wallet = await agentAccount(tx, companyId, agentId);
      const bank = await bankAccount(tx, companyId);
      const amount = Math.round(grade.monthlyCoins * 0.5);
      const period = new Date().toISOString().slice(0, 7);
      const base = `${companyId}:${agentId}:hire:${hiringEventId}`;
      const first = await movement(tx, { companyId, accountId: wallet.id, kind: "entry_bonus", amountCoins: amount,
        period, sourceRef: `${base}:agent`, description: "Entry bonus" });
      if (!first) return { amount, applied: false };
      await movement(tx, { companyId, accountId: bank.id, kind: "entry_bonus", amountCoins: -amount,
        period, sourceRef: `${base}:bank`, description: "Entry bonus issued" });
      return { amount, applied: true };
    });
  }

  async function charge(companyId: string, agentId: string, input: {
    kind: ChargeKind; amount: number; sourceRef: string; description: string; merchant?: string; occurredAt?: Date;
    freeIfInDebt?: boolean; period?: string;
  }) {
    validAmount(input.amount);
    if (!input.sourceRef) throw new Error("Origin reference is required");
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const grade = await agentAndGrade(tx, companyId, agentId);
      const wallet = await agentAccount(tx, companyId, agentId);
      const bank = await bankAccount(tx, companyId);
      const sourceRef = `${companyId}:${agentId}:${input.sourceRef}:agent`;
      const [old] = await tx.select().from(clipcityLedger)
        .where(and(eq(clipcityLedger.kind, input.kind), eq(clipcityLedger.sourceRef, sourceRef))).limit(1);
      if (old) return { charged: 0, applied: false };
      const currentBalance = await accountBalance(tx, wallet.id);
      const mayApply = !(input.freeIfInDebt && currentBalance < 0)
        && currentBalance - input.amount >= -grade.monthlyCoins;
      const occurredAt = input.occurredAt ?? new Date();
      const period = input.period ?? occurredAt.toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("Expected period YYYY-MM");
      await movement(tx, { companyId, accountId: wallet.id, kind: input.kind, amountCoins: -input.amount,
        applied: mayApply, period, sourceRef, description: input.description,
        merchant: input.merchant ?? null, occurredAt });
      if (mayApply) await movement(tx, { companyId, accountId: bank.id, kind: input.kind, amountCoins: input.amount,
        period, sourceRef: `${companyId}:${agentId}:${input.sourceRef}:bank`, description: `${input.description} received`,
        merchant: input.merchant ?? null, occurredAt });
      return { charged: mayApply ? input.amount : 0, applied: mayApply };
    });
  }

  async function shopList(companyId: string) {
    const shops = await db.select({ id: clipcityShops.id, name: clipcityShops.name, kind: clipcityShops.kind })
      .from(clipcityShops).where(and(eq(clipcityShops.companyId, companyId), eq(clipcityShops.active, true)));
    return Promise.all(shops.map(async (shop) => {
      const wares = await db.select({ name: clipcityItems.name }).from(clipcityItems)
        .where(and(eq(clipcityItems.companyId, companyId), eq(clipcityItems.shopId, shop.id)))
        .orderBy(clipcityItems.name).limit(3);
      return { ...shop, sells: wares.map((ware) => ware.name) };
    }));
  }

  async function shopItems(companyId: string, shopId: string) {
    const [shop] = await db.select({ id: clipcityShops.id }).from(clipcityShops)
      .where(and(eq(clipcityShops.companyId, companyId), eq(clipcityShops.id, shopId), eq(clipcityShops.active, true))).limit(1);
    if (!shop) throw new Error("Shop is not available in this company");
    return db.select({ id: clipcityItems.id, name: clipcityItems.name, priceCoins: clipcityItems.priceCoins,
      statusPoints: clipcityItems.statusPoints }).from(clipcityItems)
      .where(and(eq(clipcityItems.companyId, companyId), eq(clipcityItems.shopId, shopId)));
  }

  async function ownedItems(companyId: string, agentId: string) {
    await agentAndGrade(db, companyId, agentId);
    const wallet = await account(db, companyId, agentId);
    if (!wallet) return [];
    return db.select({ itemId: clipcityOwnedItems.itemId, boughtAt: clipcityOwnedItems.boughtAt })
      .from(clipcityOwnedItems).where(and(eq(clipcityOwnedItems.companyId, companyId),
        eq(clipcityOwnedItems.accountId, wallet.id), isNull(clipcityOwnedItems.lostAt)));
  }

  async function buy(companyId: string, agentId: string, itemId: string, purchaseId: string) {
    if (!purchaseId) throw new Error("Purchase ID is required");
    return db.transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const wallet = await agentAccount(tx, companyId, agentId);
      const bank = await bankAccount(tx, companyId);
      const [item] = await tx.select({ id: clipcityItems.id, priceCoins: clipcityItems.priceCoins,
        name: clipcityItems.name, shopName: clipcityShops.name })
        .from(clipcityItems).innerJoin(clipcityShops, eq(clipcityItems.shopId, clipcityShops.id))
        .where(and(eq(clipcityItems.companyId, companyId), eq(clipcityItems.id, itemId),
          eq(clipcityShops.companyId, companyId), eq(clipcityShops.active, true))).limit(1);
      if (!item) throw new Error("Item is not available in this company");
      const base = `${companyId}:${agentId}:purchase:${purchaseId}`;
      const [old] = await tx.select({ id: clipcityLedger.id }).from(clipcityLedger)
        .where(and(eq(clipcityLedger.kind, "shop"), eq(clipcityLedger.sourceRef, `${base}:agent`))).limit(1);
      if (old) return { priceCoins: item.priceCoins, applied: false };
      if (await accountBalance(tx, wallet.id) < item.priceCoins) throw new Error("Insufficient funds");
      const period = new Date().toISOString().slice(0, 7);
      await movement(tx, { companyId, accountId: wallet.id, kind: "shop", amountCoins: -item.priceCoins,
        period, sourceRef: `${base}:agent`, description: `Card purchase: ${item.name}`, merchant: item.shopName });
      await movement(tx, { companyId, accountId: bank.id, kind: "shop", amountCoins: item.priceCoins,
        period, sourceRef: `${base}:bank`, description: `Card purchase received: ${item.name}`, merchant: item.shopName });
      await tx.insert(clipcityOwnedItems).values({ companyId, accountId: wallet.id, itemId });
      return { priceCoins: item.priceCoins, applied: true };
    });
  }

  async function statement(companyId: string, agentId: string, asOf: Date = new Date()) {
    await agentAndGrade(db, companyId, agentId);
    const wallet = await account(db, companyId, agentId);
    if (!wallet) return [];
    const from = new Date(asOf.getTime() - 30 * 24 * 60 * 60 * 1000);
    const rows = await db.select({ kind: clipcityLedger.kind, amountCoins: clipcityLedger.amountCoins,
      applied: clipcityLedger.applied, merchant: clipcityLedger.merchant,
      description: clipcityLedger.description, occurredAt: clipcityLedger.occurredAt })
      .from(clipcityLedger).where(and(eq(clipcityLedger.companyId, companyId),
        eq(clipcityLedger.accountId, wallet.id), gte(clipcityLedger.occurredAt, from),
        lte(clipcityLedger.occurredAt, asOf))).orderBy(desc(clipcityLedger.occurredAt));
    return rows.map((row) => {
      const cardPurchase = row.amountCoins < 0;
      return {
        ...row,
        displayDescription: cardPurchase
          ? `Card purchase at ${row.merchant ?? "the city"}: ${row.description}${row.applied ? "" : " (not applied)"}`
          : row.description,
        agentMessage: cardPurchase && row.applied
          ? `You bought ${row.description} with your card at ${row.merchant ?? "the city"}.`
          : row.description,
      };
    });
  }

  return { balance, monthlyInputs, regulateMonthly, payMonthlyBonus, payDaily, entryBonus, charge, shopList, shopItems, ownedItems, buy, statement };
}
