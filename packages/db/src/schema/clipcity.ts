import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

/**
 * City view tables (spec 001, data-model v2). Grid coordinates are (col, row) of the
 * shared isometric system; every amount is an integer number of coins.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true });
const companyRef = () =>
  uuid("company_id")
    .notNull()
    .references(() => companies.id, { onDelete: "cascade" });
const audit = () => ({
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
const oneOf = (column: unknown, values: readonly string[]) =>
  sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`;

// ---------------------------------------------------------------- map and state

export const CITY_OBJECT_ENTITY_TYPES = ["agent", "project", "client", "product", "provider", "civic", "container", "none"] as const;

export const clipcityCities = pgTable(
  "clipcity_cities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    seed: text("seed").notNull(),
    gridCols: integer("grid_cols").notNull(),
    gridRows: integer("grid_rows").notNull(),
    layoutVersion: integer("layout_version").notNull().default(1),
    generatedAt: ts("generated_at").notNull().defaultNow(),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_cities_company_uq").on(table.companyId),
    check("clipcity_cities_grid_check", sql`${table.gridCols} > 0 AND ${table.gridRows} > 0`),
  ],
);

export const clipcityObjects = pgTable(
  "clipcity_objects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    cityId: uuid("city_id")
      .notNull()
      .references(() => clipcityCities.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    zone: text("zone").notNull(),
    anchorCol: integer("anchor_col").notNull(),
    anchorRow: integer("anchor_row").notNull(),
    width: integer("width").notNull(),
    depth: integer("depth").notNull(),
    floors: integer("floors").notNull().default(1),
    spriteKey: text("sprite_key").notNull(),
    locked: boolean("locked").notNull().default(false),
    demolishedAt: ts("demolished_at"),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_objects_entity_uq").on(table.cityId, table.entityType, table.entityId),
    index("clipcity_objects_city_idx").on(table.cityId),
    check("clipcity_objects_footprint_check", sql`${table.width} >= 1 AND ${table.depth} >= 1`),
    check("clipcity_objects_floors_check", sql`${table.floors} >= 1`),
    check("clipcity_objects_entity_type_check", oneOf(table.entityType, CITY_OBJECT_ENTITY_TYPES)),
  ],
);

export const clipcityRoadSegments = pgTable(
  "clipcity_road_segments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    cityId: uuid("city_id")
      .notNull()
      .references(() => clipcityCities.id, { onDelete: "cascade" }),
    fromCol: integer("from_col").notNull(),
    fromRow: integer("from_row").notNull(),
    toCol: integer("to_col").notNull(),
    toRow: integer("to_row").notNull(),
    kind: text("kind").notNull(),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_road_segments_uq").on(table.cityId, table.fromCol, table.fromRow, table.toCol, table.toRow),
    check("clipcity_road_segments_kind_check", oneOf(table.kind, ["street", "avenue", "highway", "bridge", "gate_road"])),
    check(
      "clipcity_road_segments_adjacent_check",
      sql`abs(${table.fromCol} - ${table.toCol}) + abs(${table.fromRow} - ${table.toRow}) = 1`,
    ),
  ],
);

export const clipcityContainerLinks = pgTable(
  "clipcity_container_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    cityId: uuid("city_id")
      .notNull()
      .references(() => clipcityCities.id, { onDelete: "cascade" }),
    fromObjectId: uuid("from_object_id")
      .notNull()
      .references(() => clipcityObjects.id, { onDelete: "cascade" }),
    toObjectId: uuid("to_object_id")
      .notNull()
      .references(() => clipcityObjects.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_container_links_uq").on(table.fromObjectId, table.toObjectId, table.reason),
    check("clipcity_container_links_reason_check", oneOf(table.reason, ["network", "compose", "depends_on"])),
  ],
);

export const clipcityBuildArea = pgTable("clipcity_build_area", {
  cityId: uuid("city_id")
    .primaryKey()
    .references(() => clipcityCities.id, { onDelete: "cascade" }),
  companyId: companyRef(),
  diskTotalBytes: bigint("disk_total_bytes", { mode: "number" }),
  areaCells: integer("area_cells").notNull(),
  sampledAt: ts("sampled_at").notNull(),
  ...audit(),
});

export const clipcityBuildingStates = pgTable(
  "clipcity_building_states",
  {
    objectId: uuid("object_id")
      .primaryKey()
      .references(() => clipcityObjects.id, { onDelete: "cascade" }),
    companyId: companyRef(),
    stateVersion: bigint("state_version", { mode: "number" }).notNull(),
    activity: text("activity").notNull(),
    openTasks: integer("open_tasks").notNull().default(0),
    blockedTasks: integer("blocked_tasks").notNull().default(0),
    needsJegorCount: integer("needs_jegor_count").notNull().default(0),
    monthSpendCents: integer("month_spend_cents"),
    diskBytes: bigint("disk_bytes", { mode: "number" }),
    computedAt: ts("computed_at").notNull(),
    ...audit(),
  },
  (table) => [
    index("clipcity_building_states_version_idx").on(table.companyId, table.stateVersion),
    check("clipcity_building_states_activity_check", oneOf(table.activity, ["idle", "working", "blocked", "paused", "abandoned"])),
  ],
);

export const clipcityCitizens = pgTable(
  "clipcity_citizens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    objectId: uuid("object_id").references(() => clipcityObjects.id, { onDelete: "set null" }),
    profession: text("profession").notNull(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    workstationCol: integer("workstation_col"),
    workstationRow: integer("workstation_row"),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_citizens_agent_uq").on(table.agentId)],
);

/** A product tower or factory inside the city (not a Paperclip company). */
export const clipcityCompanies = pgTable(
  "clipcity_companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    kind: text("kind").notNull(),
    projectId: uuid("project_id"),
    clientId: uuid("client_id"),
    floorFactoryObjectId: uuid("floor_factory_object_id").references(() => clipcityObjects.id, { onDelete: "set null" }),
    floorOfficesObjectId: uuid("floor_offices_object_id").references(() => clipcityObjects.id, { onDelete: "set null" }),
    softBudgetUsdCents: integer("soft_budget_usd_cents"),
    ...audit(),
  },
  (table) => [
    check("clipcity_companies_kind_check", oneOf(table.kind, ["product_tower", "client_factory", "personal_factory"])),
  ],
);

export const clipcityCompanyMembers = pgTable(
  "clipcity_company_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    cityCompanyId: uuid("city_company_id")
      .notNull()
      .references(() => clipcityCompanies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_company_members_agent_uq").on(table.agentId)],
);

export const clipcityCompanyLedgers = pgTable(
  "clipcity_company_ledgers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    cityCompanyId: uuid("city_company_id")
      .notNull()
      .references(() => clipcityCompanies.id, { onDelete: "cascade" }),
    year: integer("year").notNull(),
    usdRevenueCents: bigint("usd_revenue_cents", { mode: "number" }),
    usdAiCostCents: bigint("usd_ai_cost_cents", { mode: "number" }),
    coinPayroll: bigint("coin_payroll", { mode: "number" }).notNull().default(0),
    coinBills: bigint("coin_bills", { mode: "number" }).notNull().default(0),
    coinFines: bigint("coin_fines", { mode: "number" }).notNull().default(0),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_company_ledgers_year_uq").on(table.cityCompanyId, table.year)],
);

// ---------------------------------------------------------------- economy

export const clipcityParams = pgTable(
  "clipcity_params",
  {
    companyId: companyRef(),
    key: text("key").notNull(),
    valueJson: jsonb("value_json").notNull(),
    updatedBy: text("updated_by").notNull(),
    ...audit(),
  },
  (table) => [primaryKey({ name: "clipcity_params_pk", columns: [table.companyId, table.key] })],
);

export const clipcityPayGrades = pgTable(
  "clipcity_pay_grades",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    role: text("role").notNull(),
    class: text("class").notNull(),
    ralEur: integer("ral_eur").notNull(),
    monthlyCoins: integer("monthly_coins").notNull(),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_pay_grades_role_uq").on(table.companyId, table.role),
    check("clipcity_pay_grades_class_check", oneOf(table.class, ["executor", "specialist", "middle_manager", "executive"])),
    check("clipcity_pay_grades_monthly_check", sql`${table.monthlyCoins} = round(${table.ralEur} / 12.0)`),
  ],
);

export const clipcityAccounts = pgTable(
  "clipcity_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    ownerAgentId: uuid("owner_agent_id").references(() => agents.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    openedAt: ts("opened_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_accounts_open_owner_uq").on(table.ownerAgentId).where(sql`${table.closedAt} IS NULL`),
    check("clipcity_accounts_kind_check", oneOf(table.kind, ["agent", "bank"])),
  ],
);

export const CITY_LEDGER_KINDS = [
  "salary",
  "tax",
  "bonus_pool",
  "entry_bonus",
  "food",
  "rent",
  "bill",
  "fine_paid",
  "fine_share",
  "fine_penalty",
  "shop",
  "lawyer",
  "wealth_tax",
  "dividend",
  "forfeit",
  "transfer_of_title",
] as const;

/** Append-only row by row: UPDATE and DELETE are rejected by a trigger (0597). TRUNCATE, never run by the application, is allowed for admin/test cleanup (0598). */
export const clipcityLedger = pgTable(
  "clipcity_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => clipcityAccounts.id),
    kind: text("kind").notNull(),
    amountCoins: integer("amount_coins").notNull(),
    applied: boolean("applied").notNull().default(true),
    period: text("period").notNull(),
    sourceRef: text("source_ref").notNull(),
    description: text("description").notNull(),
    merchant: text("merchant"),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("clipcity_ledger_kind_source_uq").on(table.kind, table.sourceRef),
    index("clipcity_ledger_account_idx").on(table.accountId, table.occurredAt),
    check("clipcity_ledger_kind_check", oneOf(table.kind, CITY_LEDGER_KINDS)),
    check("clipcity_ledger_period_check", sql`${table.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);

export const clipcityBonusRuns = pgTable(
  "clipcity_bonus_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    month: text("month").notNull(),
    fundCoins: integer("fund_coins").notNull(),
    pJson: jsonb("p_json").notNull(),
    paidAt: ts("paid_at"),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_bonus_runs_month_uq").on(table.companyId, table.month)],
);

export const clipcityMoneySupply = pgTable(
  "clipcity_money_supply",
  {
    companyId: companyRef(),
    month: text("month").notNull(),
    supplyCoins: bigint("supply_coins", { mode: "number" }).notNull(),
    payrollCoins: bigint("payroll_coins", { mode: "number" }).notNull(),
    ratio: doublePrecision("ratio").notNull(),
    wealthTaxRate: doublePrecision("wealth_tax_rate").notNull(),
    fundFactor: doublePrecision("fund_factor").notNull(),
    dividendCoins: integer("dividend_coins").notNull().default(0),
    ...audit(),
  },
  (table) => [primaryKey({ name: "clipcity_money_supply_pk", columns: [table.companyId, table.month] })],
);

export const clipcityShops = pgTable(
  "clipcity_shops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    active: boolean("active").notNull().default(true),
    ...audit(),
  },
  (table) => [check("clipcity_shops_kind_check", oneOf(table.kind, ["home", "food"]))],
);

export const clipcityItems = pgTable(
  "clipcity_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => clipcityShops.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    priceCoins: integer("price_coins").notNull(),
    statusPoints: integer("status_points").notNull().default(0),
    ...audit(),
  },
  (table) => [check("clipcity_items_price_check", sql`${table.priceCoins} >= 0`)],
);

export const clipcityOwnedItems = pgTable("clipcity_owned_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  accountId: uuid("account_id")
    .notNull()
    .references(() => clipcityAccounts.id),
  itemId: uuid("item_id")
    .notNull()
    .references(() => clipcityItems.id),
  boughtAt: ts("bought_at").notNull().defaultNow(),
  lostAt: ts("lost_at"),
  ...audit(),
});

/** Last 30 days of movements, shown as a card statement. */
export const clipcityStatementLines = pgView("clipcity_statement_lines").as((qb) =>
  qb
    .select({
      id: clipcityLedger.id,
      companyId: clipcityLedger.companyId,
      accountId: clipcityLedger.accountId,
      kind: clipcityLedger.kind,
      amountCoins: clipcityLedger.amountCoins,
      applied: clipcityLedger.applied,
      description: clipcityLedger.description,
      merchant: clipcityLedger.merchant,
      occurredAt: clipcityLedger.occurredAt,
    })
    .from(clipcityLedger)
    .where(sql`${clipcityLedger.occurredAt} >= now() - interval '30 days'`),
);

// ---------------------------------------------------------------- government

export const clipcityCouncilCases = pgTable(
  "clipcity_council_cases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    kind: text("kind").notNull(),
    subjectAgentId: uuid("subject_agent_id").references(() => agents.id, { onDelete: "set null" }),
    subjectProvider: text("subject_provider"),
    role: text("role").notNull(),
    cityCompanyId: uuid("city_company_id").references(() => clipcityCompanies.id, { onDelete: "set null" }),
    triggerJson: jsonb("trigger_json").notNull(),
    dossierJson: jsonb("dossier_json").notNull(),
    status: text("status").notNull().default("open"),
    supremeProvider: text("supreme_provider"),
    decision: text("decision"),
    caseDoc: text("case_doc"),
    decidedAt: ts("decided_at"),
    ...audit(),
  },
  (table) => [
    check("clipcity_council_cases_kind_check", oneOf(table.kind, ["hire", "fire"])),
    check("clipcity_council_cases_status_check", oneOf(table.status, ["open", "suspended", "decided"])),
    check(
      "clipcity_council_cases_supreme_check",
      sql`${table.supremeProvider} IS NULL OR ${table.subjectProvider} IS NULL OR ${table.supremeProvider} <> ${table.subjectProvider}`,
    ),
  ],
);

export const clipcityCouncilOpinions = pgTable("clipcity_council_opinions", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  caseId: uuid("case_id")
    .notNull()
    .references(() => clipcityCouncilCases.id, { onDelete: "cascade" }),
  judgeProvider: text("judge_provider").notNull(),
  sameProvider: boolean("same_provider").notNull(),
  opinionJson: jsonb("opinion_json").notNull(),
  valid: boolean("valid").notNull().default(true),
  ...audit(),
});

export const clipcityNotices = pgTable("clipcity_notices", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  kind: text("kind").notNull(),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  role: text("role"),
  cityCompanyId: uuid("city_company_id").references(() => clipcityCompanies.id, { onDelete: "set null" }),
  reason: text("reason").notNull(),
  readAt: ts("read_at"),
  ...audit(),
});

export const clipcityPatrols = pgTable(
  "clipcity_patrols",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    officerAgentId: uuid("officer_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    targetKind: text("target_kind").notNull(),
    targetRef: text("target_ref").notNull(),
    targetAgentId: uuid("target_agent_id").references(() => agents.id, { onDelete: "set null" }),
    rulesChecked: jsonb("rules_checked").notNull(),
    startedAt: ts("started_at").notNull(),
    endedAt: ts("ended_at"),
    outcome: text("outcome").notNull().default("none"),
    fineId: uuid("fine_id"),
    ...audit(),
  },
  (table) => [check("clipcity_patrols_outcome_check", oneOf(table.outcome, ["none", "fine"]))],
);

export const clipcityFines = pgTable(
  "clipcity_fines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    patrolId: uuid("patrol_id")
      .notNull()
      .references(() => clipcityPatrols.id),
    defendantAgentId: uuid("defendant_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    defendantProvider: text("defendant_provider").notNull(),
    officerProvider: text("officer_provider").notNull(),
    judgeProvider: text("judge_provider"),
    articleId: text("article_id").notNull(),
    evidenceJson: jsonb("evidence_json").notNull(),
    severity: text("severity").notNull(),
    amountCoins: integer("amount_coins").notNull(),
    status: text("status").notNull().default("awaiting_judge"),
    verdictAt: ts("verdict_at"),
    officerShareCoins: integer("officer_share_coins"),
    penaltyCoins: integer("penalty_coins"),
    ...audit(),
  },
  (table) => [
    check("clipcity_fines_severity_check", oneOf(table.severity, ["light", "medium", "serious"])),
    check(
      "clipcity_fines_status_check",
      oneOf(table.status, ["awaiting_judge", "confirmed", "cancelled_good_faith", "unfounded", "pardoned"]),
    ),
    check(
      "clipcity_fines_judge_check",
      sql`${table.judgeProvider} IS NULL OR (${table.judgeProvider} <> ${table.defendantProvider} AND ${table.judgeProvider} <> ${table.officerProvider})`,
    ),
  ],
);

export const clipcityPromptVersions = pgTable(
  "clipcity_prompt_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    diffFromPrevious: text("diff_from_previous"),
    reason: text("reason").notNull(),
    author: text("author").notNull(),
    ratingsBefore: jsonb("ratings_before"),
    ratingsAfter: jsonb("ratings_after"),
    rolledBackAt: ts("rolled_back_at"),
    ...audit(),
  },
  (table) => [
    uniqueIndex("clipcity_prompt_versions_agent_version_uq").on(table.agentId, table.version),
    check("clipcity_prompt_versions_author_check", oneOf(table.author, ["council", "psychologist", "rollback"])),
  ],
);

export const clipcityReferrals = pgTable("clipcity_referrals", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  fromDoctorAgentId: uuid("from_doctor_agent_id").references(() => agents.id, { onDelete: "set null" }),
  signalsJson: jsonb("signals_json").notNull(),
  status: text("status").notNull(),
  ...audit(),
});

export const clipcityTherapySessions = pgTable("clipcity_therapy_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  referralId: uuid("referral_id").references(() => clipcityReferrals.id, { onDelete: "set null" }),
  reason: text("reason").notNull(),
  outcome: text("outcome"),
  promptVersionId: uuid("prompt_version_id").references(() => clipcityPromptVersions.id, { onDelete: "set null" }),
  runId: uuid("run_id"),
  ...audit(),
});

// Legal search vectors use the configured 1536-dimensional embedding model (T073).
export const clipcityLaws = pgTable(
  "clipcity_laws",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    bodyEn: text("body_en").notNull(),
    embedding: vector("embedding", { dimensions: 1536 }),
    effectiveFrom: ts("effective_from").notNull(),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_laws_version_uq").on(table.companyId, table.title, table.version)],
);

export const clipcityCityRules = pgTable(
  "clipcity_city_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: companyRef(),
    code: text("code").notNull().default("legacy"),
    version: integer("version").notNull(),
    bodyEn: text("body_en").notNull(),
    effectiveFrom: ts("effective_from").notNull(),
    ...audit(),
  },
  (table) => [uniqueIndex("clipcity_city_rules_code_version_uq").on(table.companyId, table.code, table.version)],
);

export const clipcityPrecedents = pgTable("clipcity_precedents", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  fineId: uuid("fine_id")
    .notNull()
    .references(() => clipcityFines.id),
  summaryEn: text("summary_en").notNull(),
  embedding: vector("embedding", { dimensions: 1536 }),
  finalAt: ts("final_at").notNull(),
  ...audit(),
});

export const clipcityLawyerCalls = pgTable("clipcity_lawyer_calls", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: companyRef(),
  requesterAgentId: uuid("requester_agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  question: text("question").notNull(),
  costCoins: integer("cost_coins").notNull(),
  paid: boolean("paid").notNull().default(false),
  proceededAtOwnRisk: boolean("proceeded_at_own_risk").notNull().default(false),
  ...audit(),
});
