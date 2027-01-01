import { pgTable, uuid, text, integer, timestamp, index } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/** A durable, single-use Board decision. The URL contains only this row's ID. */
export const agentProxyApprovals = pgTable("agent_proxy_approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id),
  issueId: uuid("issue_id").notNull().references(() => issues.id),
  agentId: uuid("agent_id").notNull().references(() => agents.id),
  agentName: text("agent_name").notNull(),
  adapterType: text("adapter_type").notNull(),
  actionVersion: integer("action_version").notNull(),
  expectedConfigurationRevision: text("expected_configuration_revision").notNull(),
  approverUserId: text("approver_user_id").notNull().references(() => authUsers.id),
  createdByAgentId: uuid("created_by_agent_id").notNull().references(() => agents.id),
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolvedByUserId: text("resolved_by_user_id").references(() => authUsers.id),
}, table => ({
  companyIssueIdx: index("agent_proxy_approvals_company_issue_idx").on(table.companyId, table.issueId),
  companyAgentIdx: index("agent_proxy_approvals_company_agent_idx").on(table.companyId, table.agentId),
}));
