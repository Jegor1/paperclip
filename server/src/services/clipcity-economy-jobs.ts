import { eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { clipcityEconomyService } from "./clipcity-economy.js";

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
      .where(eq(agents.companyId, companyId));
    return rows.map((row) => row.id);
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

  return { runFood, runRent };
}
