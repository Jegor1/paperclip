import { eq } from "drizzle-orm";
import { clipcityParams, clipcityPayGrades, type Db } from "@paperclipai/db";
import { type createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { clipcityEconomyJobs } from "./clipcity-economy-jobs.js";
import { type VerifiedPerformanceReader } from "./clipcity-performance.js";

const SCHEDULE = {
  regulator: { hour: 0, minute: 0, monthly: true },
  salary: { hour: 0, minute: 5, monthly: false },
  rent: { hour: 0, minute: 10, monthly: true },
  disk: { hour: 0, minute: 12, monthly: true },
  bonus: { hour: 0, minute: 15, monthly: true },
  wealth: { hour: 0, minute: 20, monthly: false },
  breakfast: { hour: 7, minute: 30, monthly: false },
  lunch: { hour: 12, minute: 30, monthly: false },
  dinner: { hour: 19, minute: 30, monthly: false },
} as const;
type Job = keyof typeof SCHEDULE;
const rome = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", year: "numeric",
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function local(at: Date) {
  const parts = rome.formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day"),
    hour: value("hour"), minute: value("minute") };
}

function romanInstant(year: number, month: number, day: number, hour: number, minute: number) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = wall;
  for (let i = 0; i < 2; i++) {
    const observed = local(new Date(candidate));
    const offset = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute) - candidate;
    candidate = wall - offset;
  }
  const actual = local(new Date(candidate));
  if (actual.year !== year || actual.month !== month || actual.day !== day
    || actual.hour !== hour || actual.minute !== minute) throw new Error("Unavailable Europe/Rome wall time");
  return new Date(candidate);
}

/** Next actual deadline, including CET/CEST transitions. */
export function nextRomeJob(job: Job, after: Date): Date | null {
  if (Number.isNaN(after.getTime())) throw new Error("Invalid scheduler time");
  const current = local(after);
  for (let days = 0; days <= 35; days++) {
    const date = new Date(Date.UTC(current.year, current.month - 1, current.day + days));
    if (SCHEDULE[job].monthly && date.getUTCDate() !== 1) continue;
    const candidate = romanInstant(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
      SCHEDULE[job].hour, SCHEDULE[job].minute);
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  return null;
}

/** Reconcile the current local day and month on startup as well as at each deadline. */
export function dueEconomyJobs(at: Date): Job[] {
  if (Number.isNaN(at.getTime())) throw new Error("Invalid scheduler time");
  const current = local(at);
  return (Object.keys(SCHEDULE) as Job[]).filter((job) => {
    const day = SCHEDULE[job].monthly ? 1 : current.day;
    return romanInstant(current.year, current.month, day, SCHEDULE[job].hour,
      SCHEDULE[job].minute).getTime() <= at.getTime();
  });
}

function priorTwoMonths(month: string) {
  const [year, value] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, value! - 3, 1)).toISOString().slice(0, 7);
}

/** One shared work-scheduler registration; no agent run or idle polling. */
export function registerClipcityEconomyWork(db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, read: VerifiedPerformanceReader,
  now: () => Date = () => new Date()) {
  const jobs = clipcityEconomyJobs(db);
  let configured = false;
  return coordinator.register(DELIVERY_QUEUES.clipcityEconomy, {
    retryMs: 60_000,
    hasPending: async () => false,
    nextRunAt: () => configured ? Math.min(...(Object.keys(SCHEDULE) as Job[])
      .map((job) => nextRomeJob(job, now())?.getTime() ?? Number.POSITIVE_INFINITY)) : null,
    run: async (signal) => {
      const companies = await db.selectDistinct({ companyId: clipcityPayGrades.companyId }).from(clipcityPayGrades);
      configured = companies.length > 0;
      if (!configured) return;
      const at = now();
      const clock = local(at);
      const day = `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`;
      const month = day.slice(0, 7);
      const errors: unknown[] = [];
      for (const { companyId } of companies) {
        const prices = new Map((await db.select({ key: clipcityParams.key, value: clipcityParams.valueJson })
          .from(clipcityParams).where(eq(clipcityParams.companyId, companyId)))
          .map((row) => [row.key, row.value]));
        const price = (key: string) => {
          const value = prices.get(key);
          if (value === undefined) return null;
          if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`Invalid city price ${key}`);
          return Number(value);
        };
        for (const job of dueEconomyJobs(at)) {
          if (signal.aborted) return;
          try {
            switch (job) {
              case "regulator": await jobs.runMonthlyRegulator(companyId, month); break;
              case "salary": await jobs.runDailyPay(companyId, day); break;
              case "rent": {
                const amount = price("monthly_rent_coins");
                if (amount !== null) await jobs.runRent(companyId,
                  romanInstant(clock.year, clock.month, 1, 0, 10), { monthlyRentCoins: amount });
                break;
              }
              case "disk": {
                const amount = price("coins_per_gib");
                if (amount !== null) await jobs.runDiskBills(companyId, month, { coinsPerGiB: amount });
                break;
              }
              case "bonus": await jobs.runMonthlyBonus(companyId, priorTwoMonths(month), `${month}-01`, read); break;
              case "wealth": await jobs.assignWealthTasks(companyId, day); break;
              case "breakfast": case "lunch": case "dinner": {
                const amount = price("daily_food_coins");
                if (amount !== null) await jobs.runFood(companyId, job,
                  romanInstant(clock.year, clock.month, clock.day, SCHEDULE[job].hour, SCHEDULE[job].minute),
                  { dailyFoodCoins: amount });
                break;
              }
            }
          } catch (error) { errors.push(error); }
        }
      }
      if (errors.length) throw new AggregateError(errors, "City economy job reconciliation failed");
    },
  });
}
