import { and, eq, inArray, notInArray } from "drizzle-orm";
import { agents, chatConversations, issues, type Db } from "@paperclipai/db";
import { isAgentStatusInvokable } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { persistActivity } from "./activity-log.js";
import { issueService } from "./issues.js";

type AgentChoice = { id: string; name: string; role: string; status: string };

export type UnavailableAgentTransferReason =
  | "conversation_identity_fixed"
  | "chat_binding_agent_locked"
  | "no_active_replacement"
  | "transfer_failed";

export type UnavailableAgentTransfer = {
  /** Ordinary tasks now assigned to the replacement agent. */
  transferred: string[];
  /** Tasks left with the unavailable agent, each traced in the activity log. */
  kept: Array<{ task: string; reason: UnavailableAgentTransferReason }>;
  replacementId: string | null;
};

export const UNAVAILABLE_AGENT_HANDOFF_ACTION = "issue.unavailable_agent_handoff_skipped";

export function replacementForUnavailableAgent(source: AgentChoice, companyAgents: AgentChoice[]): AgentChoice | null {
  const active = companyAgents.filter((agent) =>
    agent.id !== source.id && isAgentStatusInvokable(agent.status as Parameters<typeof isAgentStatusInvokable>[0]));
  const originalName = source.name.replace(/\s+dismess[oa].*$/i, "").trim();
  const sameRole = source.role === "general" ? [] : active.filter((agent) => agent.role === source.role);
  return active.find((agent) => agent.name.toLocaleLowerCase() === originalName.toLocaleLowerCase())
    ?? (sameRole.length === 1 ? sameRole[0] : undefined)
    ?? active.find((agent) => /^direzione$/i.test(agent.name))
    ?? null;
}

/**
 * Called inside the agent status-change transaction, before the pause/termination becomes visible.
 * It never aborts that transition. Conversations and channel-bound tasks keep their fixed agent;
 * ordinary tasks move one by one inside a savepoint. Every task that stays is traced in the
 * activity log with the reason, in the same transaction.
 */
export async function transferUnavailableAgentTasks(tx: Db, companyId: string, sourceId: string): Promise<UnavailableAgentTransfer> {
  const result: UnavailableAgentTransfer = { transferred: [], kept: [], replacementId: null };
  const companyAgents = await tx.select({
    id: agents.id, name: agents.name, role: agents.role, status: agents.status,
  }).from(agents).where(eq(agents.companyId, companyId));
  const source = companyAgents.find((agent) => agent.id === sourceId);
  if (!source) return result;
  const tasks = await tx.select({
    id: issues.id, identifier: issues.identifier, conversationAgentId: issues.conversationAgentId,
  })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      eq(issues.assigneeAgentId, sourceId),
      notInArray(issues.status, ["done", "cancelled"]),
    ));
  if (tasks.length === 0) return result;
  const bound = new Set((await tx.select({ issueId: chatConversations.issueId })
    .from(chatConversations)
    .where(and(
      eq(chatConversations.companyId, companyId),
      inArray(chatConversations.issueId, tasks.map((task) => task.id)),
    ))).map((row) => row.issueId));
  const replacement = replacementForUnavailableAgent(source, companyAgents);
  result.replacementId = replacement?.id ?? null;

  const keep = async (task: { id: string; identifier: string | null }, reason: UnavailableAgentTransferReason) => {
    result.kept.push({ task: task.identifier ?? task.id, reason });
    await persistActivity(tx, {
      companyId,
      actorType: "system",
      actorId: "agent-lifecycle",
      action: UNAVAILABLE_AGENT_HANDOFF_ACTION,
      entityType: "issue",
      entityId: task.id,
      agentId: sourceId,
      details: { reason, sourceAgentId: sourceId, replacementAgentId: result.replacementId },
    });
  };

  for (const task of tasks) {
    if (task.conversationAgentId) { await keep(task, "conversation_identity_fixed"); continue; }
    if (bound.has(task.id)) { await keep(task, "chat_binding_agent_locked"); continue; }
    if (!replacement) { await keep(task, "no_active_replacement"); continue; }
    try {
      await tx.transaction(async (savepoint) => {
        const svc = issueService(savepoint as unknown as Db);
        const updated = await svc.update(task.id, { assigneeAgentId: replacement.id, companyGuard: companyId });
        if (updated?.assigneeAgentId !== replacement.id) throw new Error(`Could not transfer ${task.identifier ?? task.id}`);
        await svc.addComment(task.id, `Assegnazione automatica: ${source.name} non è attivo; il task passa a ${replacement.name}.`, {}, { authorType: "system" });
      });
      result.transferred.push(task.identifier ?? task.id);
    } catch (err) {
      logger.warn({ err, issueId: task.id, agentId: sourceId }, "unavailable agent task transfer failed");
      await keep(task, "transfer_failed");
    }
  }
  if (result.kept.length > 0) {
    logger.info({ agentId: sourceId, kept: result.kept }, "unavailable agent tasks kept with their fixed agent");
  }
  return result;
}
