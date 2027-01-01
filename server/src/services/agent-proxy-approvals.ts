import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentProxyApprovals, agents, authUsers, companyMemberships, issues } from "@paperclipai/db";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { updateAgentConfigurationInTransaction } from "./agent-configuration-transaction.js";

const ACTION_VERSION = 1;
const TARGET_AGENT_NAME = "Archivio 3";
const PROXY_URL = "http://127.0.0.1:31337";
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] as const;

type Approval = typeof agentProxyApprovals.$inferSelect;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Fixed action: request parameters never contain an environment key or value. */
export function applyProxyEnvironment(adapterConfig: unknown) {
  const config = record(adapterConfig);
  const env = { ...record(config.env) };
  for (const key of PROXY_KEYS) env[key] = PROXY_URL;
  return { ...config, env };
}

function publicStatus(row: Approval, configurationUnchanged: boolean) {
  return {
    id: row.id,
    companyId: row.companyId,
    issueId: row.issueId,
    agentId: row.agentId,
    agentName: row.agentName,
    actionVersion: row.actionVersion,
    status: row.status,
    configurationUnchanged,
    canApprove: row.status === "pending" && configurationUnchanged,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

export function agentProxyApprovalService(db: Db) {
  async function find(id: string, tx: Db = db) {
    return tx.select().from(agentProxyApprovals).where(eq(agentProxyApprovals.id, id)).then(rows => rows[0] ?? null);
  }

  async function current(row: Approval, tx: Db = db) {
    const agent = await tx.select().from(agents).where(and(eq(agents.id, row.agentId), eq(agents.companyId, row.companyId))).then(rows => rows[0] ?? null);
    return agent && agent.name === row.agentName && agent.adapterType === row.adapterType
      && row.actionVersion === ACTION_VERSION
      && agentConfigurationRevision(agent) === row.expectedConfigurationRevision;
  }

  async function assertApprover(row: Approval, userId: string, tx: Db = db, write = false) {
    const member = await tx.select({ id: companyMemberships.id, membershipRole: companyMemberships.membershipRole }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, row.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.status, "active"),
    )).then(rows => rows[0] ?? null);
    if (!member) throw notFound("Approval not found");
    if (row.approverUserId !== userId) throw forbidden("This approval is addressed to another Board user");
    if (write && member.membershipRole === "viewer") throw forbidden("Viewer access is read-only");
  }

  async function create(input: {
    companyId: string; issueId: string; agentId: string; approverUserId?: string;
    createdByAgentId: string; runId: string;
  }) {
    return db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      const [issue, agent] = await Promise.all([
        tx.select({ assigneeAgentId: issues.assigneeAgentId, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).then(rows => rows[0] ?? null),
        tx.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).then(rows => rows[0] ?? null),
      ]);
      if (!issue || !agent || agent.name !== TARGET_AGENT_NAME) throw notFound("Approval scope not found");
      if (issue.assigneeAgentId !== input.createdByAgentId || (issue.checkoutRunId !== input.runId && issue.executionRunId !== input.runId)) {
        throw forbidden("Current assigned task run required");
      }
      const activeMembers = await tx.select({ principalId: companyMemberships.principalId, membershipRole: companyMemberships.membershipRole }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
        ...(input.approverUserId ? [eq(companyMemberships.principalId, input.approverUserId)] : []),
      )).limit(2);
      const writableMembers = activeMembers.filter(member => member.membershipRole !== "viewer");
      const approverUserId = input.approverUserId ?? (writableMembers.length === 1 ? writableMembers[0].principalId : null);
      if (!approverUserId || writableMembers.length !== 1) {
        throw unprocessable("Choose one active Board member for this approval");
      }
      const approver = await tx.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, approverUserId)).then(rows => rows[0] ?? null);
      if (!approver) throw notFound("Board user not found");
      const [row] = await tx.insert(agentProxyApprovals).values({
        companyId: input.companyId, issueId: input.issueId, agentId: input.agentId,
        agentName: agent.name, adapterType: agent.adapterType, actionVersion: ACTION_VERSION,
        expectedConfigurationRevision: agentConfigurationRevision(agent),
        approverUserId, createdByAgentId: input.createdByAgentId,
      }).returning();
      await logActivity(tx, { companyId: input.companyId, actorType: "agent", actorId: input.createdByAgentId,
        agentId: input.createdByAgentId, runId: input.runId, action: "agent.proxy_approval_created",
        entityType: "agent_proxy_approval", entityId: row.id, issueId: input.issueId,
        details: { agentId: input.agentId, actionVersion: ACTION_VERSION, keys: PROXY_KEYS } });
      return publicStatus(row, true);
    });
  }

  async function describe(id: string, viewer: { userId?: string; agentId?: string; companyId?: string }) {
    const row = await find(id);
    if (!row) throw notFound("Approval not found");
    if (viewer.userId) await assertApprover(row, viewer.userId);
    else if (viewer.agentId !== row.createdByAgentId || viewer.companyId !== row.companyId) throw notFound("Approval not found");
    return publicStatus(row, Boolean(await current(row)));
  }

  async function approve(id: string, userId: string) {
    return db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      const row = await tx.select().from(agentProxyApprovals).where(eq(agentProxyApprovals.id, id)).for("update").then(rows => rows[0] ?? null);
      if (!row) throw notFound("Approval not found");
      await assertApprover(row, userId, tx, true);
      if (row.status === "approved") return publicStatus(row, false);
      if (row.status !== "pending") throw conflict("Approval is no longer pending");
      const agent = await tx.select().from(agents).where(and(eq(agents.id, row.agentId), eq(agents.companyId, row.companyId))).then(rows => rows[0] ?? null);
      if (!agent || agent.name !== row.agentName || agent.adapterType !== row.adapterType || row.actionVersion !== ACTION_VERSION
        || agentConfigurationRevision(agent) !== row.expectedConfigurationRevision) throw conflict("Approval target or revision changed");
      const updated = await updateAgentConfigurationInTransaction(tx, agent.id, {
        adapterConfig: applyProxyEnvironment(agent.adapterConfig),
      }, { expectedConfigurationRevision: row.expectedConfigurationRevision, recordRevision: { createdByUserId: userId, source: "patch" } });
      if (!updated) throw unprocessable("Agent configuration could not be updated");
      const [resolved] = await tx.update(agentProxyApprovals).set({ status: "approved", resolvedAt: new Date(), resolvedByUserId: userId })
        .where(eq(agentProxyApprovals.id, id)).returning();
      await logActivity(tx, { companyId: row.companyId, actorType: "user", actorId: userId,
        action: "agent.proxy_approval_approved", entityType: "agent_proxy_approval", entityId: id,
        issueId: row.issueId, details: { agentId: row.agentId, actionVersion: ACTION_VERSION, keys: PROXY_KEYS } });
      return publicStatus(resolved, false);
    });
  }

  async function revoke(id: string, actor: { userId?: string; agentId?: string; companyId?: string; runId?: string }) {
    return db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      const row = await tx.select().from(agentProxyApprovals).where(eq(agentProxyApprovals.id, id)).for("update").then(rows => rows[0] ?? null);
      if (!row) throw notFound("Approval not found");
      if (actor.userId) await assertApprover(row, actor.userId, tx, true);
      else if (actor.agentId !== row.createdByAgentId || actor.companyId !== row.companyId) throw notFound("Approval not found");
      if (row.status !== "pending") return publicStatus(row, Boolean(await current(row, tx)));
      const [resolved] = await tx.update(agentProxyApprovals).set({ status: "revoked", resolvedAt: new Date(), resolvedByUserId: actor.userId ?? null })
        .where(eq(agentProxyApprovals.id, id)).returning();
      await logActivity(tx, { companyId: row.companyId, actorType: actor.userId ? "user" : "agent",
        actorId: actor.userId ?? actor.agentId!, agentId: actor.agentId ?? null, runId: actor.runId ?? null,
        action: "agent.proxy_approval_revoked", entityType: "agent_proxy_approval", entityId: id,
        issueId: row.issueId, details: { agentId: row.agentId, actionVersion: ACTION_VERSION } });
      return publicStatus(resolved, Boolean(await current(resolved, tx)));
    });
  }

  return { create, describe, approve, revoke };
}
