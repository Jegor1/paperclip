import { index, pgTable, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/** AGE-7565: append-only history of successful plan-quota readings from managed AI connections.
 * Holds identifiers and percentages only, never credential material. */
export const quotaWindowObservations = pgTable(
  "quota_window_observations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    provider: text("provider").notNull(),
    connectionId: uuid("connection_id").notNull(),
    grantId: uuid("grant_id").notNull(),
    accountKey: text("account_key").notNull(),
    accountLabel: text("account_label"),
    windowLabel: text("window_label").notNull(),
    usedPercent: real("used_percent").notNull(),
    resetsAt: timestamp("resets_at", { withTimezone: true }),
    source: text("source").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyAccountObservedIdx: index("quota_window_observations_company_account_observed_idx").on(table.companyId, table.accountKey, table.observedAt),
    uniqueReading: uniqueIndex("quota_window_observations_reading_uq").on(table.companyId, table.accountKey, table.windowLabel, table.observedAt),
  }),
);
