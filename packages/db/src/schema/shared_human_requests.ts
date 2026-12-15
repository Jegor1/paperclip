import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { issueThreadInteractions } from "./issue_thread_interactions.js";

/**
 * AGE-8348: one formal human request per exact perimeter. Agent tasks that need
 * the same decision subscribe to the same pending request instead of opening a
 * new card or a task assigned to a human.
 */
export const sharedHumanRequests = pgTable(
  "shared_human_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    addresseeUserId: text("addressee_user_id").notNull(),
    decisionKind: text("decision_kind").notNull(),
    action: text("action").notNull(),
    scopeDigest: text("scope_digest").notNull(),
    resources: jsonb("resources").$type<string[]>().notNull(),
    scope: jsonb("scope").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("pending"),
    originIssueId: uuid("origin_issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    interactionId: uuid("interaction_id").notNull().references(() => issueThreadInteractions.id, { onDelete: "cascade" }),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    // AGE-8349: application deadline; past it the request expires (never a yes).
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull().default(sql`(now() + interval '72 hours')`),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pendingKeyUq: uniqueIndex("shared_human_requests_pending_key_uq")
      .on(table.companyId, table.addresseeUserId, table.decisionKind, table.action, table.scopeDigest)
      .where(sql`${table.status} = 'pending'`),
    interactionIdx: index("shared_human_requests_interaction_idx").on(table.interactionId),
    pendingExpiresIdx: index("shared_human_requests_pending_expires_idx")
      .on(table.expiresAt)
      .where(sql`${table.status} = 'pending'`),
  }),
);

export const sharedHumanRequestSubscribers = pgTable(
  "shared_human_request_subscribers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull().references(() => sharedHumanRequests.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    subscribedByAgentId: uuid("subscribed_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    // AGE-8349: the child task holding the work that depends on the answer;
    // cancelled on no/expiry. Outcome is copied here once, then the agent is woken.
    dependentIssueId: uuid("dependent_issue_id").references(() => issues.id, { onDelete: "set null" }),
    outcome: text("outcome"),
    outcomeRecordedAt: timestamp("outcome_recorded_at", { withTimezone: true }),
    wokenAt: timestamp("woken_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    requestIssueUq: uniqueIndex("shared_human_request_subscribers_request_issue_uq").on(table.requestId, table.issueId),
    issueIdx: index("shared_human_request_subscribers_issue_idx").on(table.issueId),
    wakeIdx: index("shared_human_request_subscribers_wake_idx")
      .on(table.outcomeRecordedAt)
      .where(sql`${table.outcome} IS NOT NULL AND ${table.wokenAt} IS NULL`),
  }),
);
