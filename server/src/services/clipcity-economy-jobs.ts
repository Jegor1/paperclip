import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { agents, clipcityBonusRuns, clipcityBuildingStates, clipcityMoneySupply, clipcityObjects, issues, type Db } from "@paperclipai/db";
import { clipcityEconomyService } from "./clipcity-economy.js";
import { issueService } from "./issues.js";
import { verifiedPerformanceScores, type VerifiedPerformanceReader } from "./clipcity-performance.js";

/** Local wall-clock schedules; the owning scheduler registers their next real deadline. */
export const CHARGE_SCHEDULES = {
  breakfast: { cron: "30 7 * * *", timezone: "Europe/Rome" },
  lunch: { cron: "30 12 * * *", timezone: "Europe/Rome" },
  dinner: { cron: "30 19 * * *", timezone: "Europe/Rome" },
  rent: { cron: "10 0 1 * *", timezone: "Europe/Rome" },
} as const;

type FoodSlot = "breakfast" | "lunch" | "dinner";

function localClock(at: Date) {
  if (Number.isNaN(at.getTime())) throw new Error("Invalid job time");
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { day: `${value("year")}-${value("month")}-${value("day")}`,
    hour: Number(value("hour")), minute: Number(value("minute")) };
}

function assertScheduledAt(at: Date, job: FoodSlot | "rent") {
  const local = localClock(at);
  const [minute, hour, day] = CHARGE_SCHEDULES[job].cron.split(" ").map(Number);
  if (local.hour !== hour || local.minute !== minute || (job === "rent" && Number(local.day.slice(-2)) !== day)) {
    throw new Error(`Not the scheduled Europe/Rome time for ${job}`);
  }
  return local.day;
}

/** Idempotent job handlers. No agent heartbeat or task execution is needed. */
export function clipcityEconomyJobs(db: Db) {
  const economy = clipcityEconomyService(db);

  async function activeAgentIds(companyId: string) {
    const rows = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.lifecycleState, "ready"),
        ne(agents.status, "terminated")));
    return rows.map((row) => row.id);
  }

  async function runDailyPay(companyId: string, day: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(day)
      || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) throw new Error("Expected a calendar day YYYY-MM-DD");
    let paidAgents = 0;
    for (const agentId of await activeAgentIds(companyId)) {
      const receipt = await economy.payDaily(companyId, agentId, day);
      if (receipt.applied) paidAgents++;
    }
    return { paidAgents };
  }

  async function runMonthlyRegulator(companyId: string, month: string) {
    return economy.regulateMonthly(companyId, month);
  }

  async function runMonthlyBonus(companyId: string, earnedMonth: string, payoutDay: string,
    read: VerifiedPerformanceReader) {
    const [paid] = await db.select({ month: clipcityBonusRuns.month }).from(clipcityBonusRuns)
      .where(and(eq(clipcityBonusRuns.companyId, companyId), eq(clipcityBonusRuns.month, earnedMonth))).limit(1);
    if (paid) return { applied: false, reason: "already paid" };
    const [snapshot] = await db.select({ month: clipcityMoneySupply.month }).from(clipcityMoneySupply)
      .where(and(eq(clipcityMoneySupply.companyId, companyId), eq(clipcityMoneySupply.month, earnedMonth))).limit(1);
    if (!snapshot) return { applied: false, reason: "no earned-month snapshot" };
    const scores = await verifiedPerformanceScores(db, companyId, earnedMonth, payoutDay, read);
    return economy.payMonthlyBonus(companyId, earnedMonth, payoutDay, scores);
  }

  async function runFood(companyId: string, slot: FoodSlot, at: Date, prices: { dailyFoodCoins: number }) {
    const day = assertScheduledAt(at, slot);
    if (!Number.isSafeInteger(prices.dailyFoodCoins) || prices.dailyFoodCoins < 0) throw new Error("Invalid food price");
    const breakfast = Math.round(prices.dailyFoodCoins * 0.15);
    const lunch = Math.round(prices.dailyFoodCoins * 0.45);
    const amounts = { breakfast, lunch, dinner: prices.dailyFoodCoins - breakfast - lunch };
    let chargedAgents = 0;
    for (const agentId of await activeAgentIds(companyId)) {
      const receipt = await economy.charge(companyId, agentId, {
        kind: "food", amount: amounts[slot], sourceRef: `food:${day}:${slot}`,
        description: `${slot} meal`, merchant: "City canteen", occurredAt: at,
        period: day.slice(0, 7), freeIfInDebt: true,
      });
      if (receipt.applied) chargedAgents++;
    }
    return { chargedAgents };
  }

  async function runRent(companyId: string, at: Date, prices: { monthlyRentCoins: number }) {
    const day = assertScheduledAt(at, "rent");
    if (!Number.isSafeInteger(prices.monthlyRentCoins) || prices.monthlyRentCoins < 0) throw new Error("Invalid rent price");
    let chargedAgents = 0;
    for (const agentId of await activeAgentIds(companyId)) {
      const receipt = await economy.charge(companyId, agentId, {
        kind: "rent", amount: prices.monthlyRentCoins, sourceRef: `rent:${day.slice(0, 7)}`,
        description: "Monthly rent", merchant: "City housing", occurredAt: at,
        period: day.slice(0, 7), freeIfInDebt: true,
      });
      if (receipt.applied) chargedAgents++;
    }
    return { chargedAgents };
  }

  async function runDiskBills(companyId: string, month: string, prices: { coinsPerGiB: number }) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("Expected billing month YYYY-MM");
    if (!Number.isSafeInteger(prices.coinsPerGiB) || prices.coinsPerGiB < 0) throw new Error("Invalid disk price");
    // Unknown usage stays unknown: a missing measurement cannot become a guessed bill.
    const measured = await db.select({ agentId: clipcityObjects.entityId, diskBytes: clipcityBuildingStates.diskBytes })
      .from(clipcityObjects)
      .innerJoin(clipcityBuildingStates, and(eq(clipcityBuildingStates.objectId, clipcityObjects.id),
        eq(clipcityBuildingStates.companyId, companyId)))
      .where(and(eq(clipcityObjects.companyId, companyId), eq(clipcityObjects.kind, "office"),
        eq(clipcityObjects.entityType, "agent"), isNull(clipcityObjects.demolishedAt),
        isNotNull(clipcityBuildingStates.diskBytes)));
    let chargedAgents = 0;
    for (const row of measured) {
      if (!row.agentId || row.diskBytes === null) continue;
      if (!Number.isSafeInteger(row.diskBytes) || row.diskBytes < 0) throw new Error("Invalid measured disk bytes");
      const amount = Math.round(row.diskBytes / 1024 ** 3 * prices.coinsPerGiB);
      const receipt = await economy.charge(companyId, row.agentId, {
        kind: "bill", amount, sourceRef: `bill:${month}`, description: "Measured disk bill",
        merchant: "City utilities", period: month,
      });
      if (receipt.applied) chargedAgents++;
    }
    return { chargedAgents };
  }

  async function assignWealthTasks(companyId: string, day: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(day)) throw new Error("Expected day YYYY-MM-DD");
    const idle = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.status, "idle"), eq(agents.lifecycleState, "ready")));
    let createdTasks = 0;
    for (const agent of idle) {
      const [open] = await db.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.assigneeAgentId, agent.id),
          inArray(issues.status, ["todo", "in_progress", "in_review", "blocked"]))).limit(1);
      if (open) continue;
      const [today] = await db.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.originKind, "clipcity_wealth"),
          eq(issues.originId, `${agent.id}:${day}`))).limit(1);
      if (today) continue;
      await issueService(db).create(companyId, {
        title: "gestione del patrimonio",
        description: "Consulta i negozi con shop_list, poi gli articoli con shop_items e gli oggetti posseduti con owned_items. Acquista con buy solo se il saldo lo consente.\n\n## Verifica\n- Il task registra la consultazione dei negozi e degli oggetti posseduti, oppure un acquisto con ricevuta atomica.",
        status: "todo", priority: "low", assigneeAgentId: agent.id,
        originKind: "clipcity_wealth", originId: `${agent.id}:${day}`,
        idempotencyKey: `clipcity_wealth:${companyId}:${agent.id}:${day}`,
      });
      createdTasks++;
    }
    return { createdTasks };
  }

  return { runDailyPay, runMonthlyRegulator, runMonthlyBonus, runFood, runRent, runDiskBills, assignWealthTasks };
}
