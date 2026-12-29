import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, issueRecoveryActions, issues } from "@paperclipai/db";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { recoveryActionShouldLeaveBoard } from "../attention-agent-routing.js";

/**
 * AGE-12946. Le azioni di recupero con proprietà `board` il cui task ha un agente
 * invocabile non sono lavoro per la board: la proprietà passa all'agente assegnato
 * (non si nasconde soltanto). Restano alla board i casi che l'agente non può risolvere
 * (limite provider, human_only, assegnatario utente, agente non invocabile).
 */
export async function routeBoardRecoveryActionsToAgents(
  db: Db,
  opts: { companyId?: string; limit?: number } = {},
): Promise<{ routed: number; actionIds: string[] }> {
  const rows = await db
    .select({
      id: issueRecoveryActions.id,
      companyId: issueRecoveryActions.companyId,
      ownerType: issueRecoveryActions.ownerType,
      cause: issueRecoveryActions.cause,
      evidence: issueRecoveryActions.evidence,
      status: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      reviewPolicy: issues.reviewPolicy,
    })
    .from(issueRecoveryActions)
    .innerJoin(issues, eq(issues.id, issueRecoveryActions.sourceIssueId))
    .where(and(
      eq(issueRecoveryActions.ownerType, "board"),
      sql`${issueRecoveryActions.status} in ('active', 'escalated')`,
      sql`${issues.assigneeAgentId} is not null`,
      opts.companyId ? eq(issueRecoveryActions.companyId, opts.companyId) : sql`true`,
    ))
    .limit(opts.limit ?? 500);
  if (rows.length === 0) return { routed: 0, actionIds: [] };

  const companyIds = [...new Set(rows.map((row) => row.companyId))];
  const agentRows = await db
    .select({ id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo, status: agents.status })
    .from(agents)
    .where(inArray(agents.companyId, companyIds));

  const actionIds: string[] = [];
  for (const row of rows) {
    const companyAgents = agentRows.filter((agent) => agent.companyId === row.companyId);
    const invokable = evaluateAgentInvokability(companyAgents.find((agent) => agent.id === row.assigneeAgentId), companyAgents).invokable;
    if (!recoveryActionShouldLeaveBoard(row, row, invokable)) continue;
    const updated = await db
      .update(issueRecoveryActions)
      .set({
        ownerType: "agent",
        ownerAgentId: row.assigneeAgentId,
        ownerUserId: null,
        evidence: { ...row.evidence, routedFromBoard: { at: new Date().toISOString(), agentId: row.assigneeAgentId, task: "AGE-12946" } },
        updatedAt: new Date(),
      })
      .where(and(eq(issueRecoveryActions.id, row.id), eq(issueRecoveryActions.ownerType, "board")))
      .returning({ id: issueRecoveryActions.id });
    if (updated.length > 0) actionIds.push(row.id);
  }
  return { routed: actionIds.length, actionIds };
}
