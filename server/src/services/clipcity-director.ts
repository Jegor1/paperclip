import { and, desc, eq, isNotNull, notInArray } from "drizzle-orm";
import { agents, clipcityNotices, clipcityParams, companies, issues, type Db } from "@paperclipai/db";
import { badRequest, notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { issueService } from "./issues.js";
import { reservedMatterOf } from "./clipcity-jegor-guard.js";

/** Director's booth (spec 001, FR-032/FR-033): orders, "Needs you" (R1-R9 only), notices, parameters. */
export const ORDER_ORIGIN_KIND = "clipcity_order";
const PARAM_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,99}$/i;

export interface OrderInput {
  title: string;
  description?: string;
  assigneeAgentId: string;
  projectId?: string | null;
}

export interface ClipcityDirectorOptions {
  /** Wakes the assignee so the order starts at once (never goes through the wallet or the police). */
  wakeup?: (agentId: string, opts: Record<string, unknown>) => Promise<unknown>;
}

export function clipcityDirectorService(db: Db, options: ClipcityDirectorOptions = {}) {
  const issueSvc = issueService(db);

  async function createOrder(companyId: string, userId: string, input: OrderInput) {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > 300) throw badRequest("title is required (max 300 characters)");
    if (typeof input.assigneeAgentId !== "string") throw badRequest("assigneeAgentId is required");
    const [agent] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.assigneeAgentId), eq(agents.companyId, companyId)));
    if (!agent) throw notFound("Agent not found");
    const issue = await issueSvc.create(companyId, {
      title,
      description: typeof input.description === "string" ? input.description : null,
      status: "todo",
      priority: "high",
      assigneeAgentId: agent.id,
      projectId: input.projectId ?? null,
      originKind: ORDER_ORIGIN_KIND,
      createdByUserId: userId,
    } as never);
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "clipcity.order_created",
      entityType: "issue",
      entityId: issue.id,
      details: { identifier: issue.identifier, assigneeAgentId: agent.id },
    });
    await options.wakeup?.(agent.id, {
      source: "assignment",
      triggerDetail: "system",
      reason: "clipcity_order",
      payload: { issueId: issue.id, mutation: "create" },
      requestedByActorType: "user",
      requestedByActorId: userId,
    });
    const [company] = await db.select({ prefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
    return {
      issueId: issue.id,
      identifier: issue.identifier as string,
      url: `/${company?.prefix ?? ""}/issues/${issue.identifier}`,
    };
  }

  /** Open tasks assigned to a board user that declare a reserved matter R1-R9; anything else is not Jegor's. */
  async function needsYou(companyId: string) {
    const rows = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        description: issues.description,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          isNotNull(issues.assigneeUserId),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(500);
    const [company] = await db.select({ prefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
    return rows.flatMap((row) => {
      const matter = reservedMatterOf(row.description);
      return matter === null
        ? []
        : [{ issueId: row.id, identifier: row.identifier, title: row.title, matter: `R${matter}`, status: row.status, url: `/${company?.prefix ?? ""}/issues/${row.identifier}` }];
    });
  }

  async function listNotices(companyId: string) {
    return db.select().from(clipcityNotices).where(eq(clipcityNotices.companyId, companyId)).orderBy(desc(clipcityNotices.createdAt)).limit(100);
  }

  async function listParams(companyId: string) {
    return db.select().from(clipcityParams).where(eq(clipcityParams.companyId, companyId));
  }

  async function setParam(companyId: string, userId: string, key: string, value: unknown) {
    if (!PARAM_KEY_RE.test(key)) throw badRequest("Invalid parameter key");
    if (value === undefined) throw badRequest("value is required");
    const now = new Date();
    const [row] = await db
      .insert(clipcityParams)
      .values({ companyId, key, valueJson: value as never, updatedBy: userId })
      .onConflictDoUpdate({
        target: [clipcityParams.companyId, clipcityParams.key],
        set: { valueJson: value as never, updatedBy: userId, updatedAt: now },
      })
      .returning();
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "clipcity.param_set",
      entityType: "company",
      entityId: companyId,
      details: { key },
    });
    return row;
  }

  return { createOrder, needsYou, listNotices, listParams, setParam };
}
