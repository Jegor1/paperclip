import { agents, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { evaluateAgentInvokability, type AgentOrgRow } from "./agent-invokability.js";

export type RoutineAssigneeResolution = {
  agentId: string;
  /** Set when the configured assignee could not be invoked and the firing was handed over. */
  fallbackFrom: string | null;
  fallbackKind: "manager" | "ceo" | null;
};

/**
 * A routine whose assignee is paused or terminated used to fail on every tick
 * forever. The firing goes instead to the first invokable agent up the
 * assignee's reporting line, else to the company's CEO / "Direzione" agent.
 * Returns null only when nobody can take it.
 */
export async function resolveInvokableRoutineAssignee(
  db: Db,
  input: { companyId: string; assigneeAgentId: string },
): Promise<RoutineAssigneeResolution | null> {
  const roster = await db.select({
    id: agents.id, companyId: agents.companyId, name: agents.name, reportsTo: agents.reportsTo,
    status: agents.status, role: agents.role, createdAt: agents.createdAt,
  }).from(agents).where(eq(agents.companyId, input.companyId));
  const byId = new Map(roster.map((agent) => [agent.id, agent]));
  const org: AgentOrgRow[] = roster;
  const invokable = (agent: AgentOrgRow | undefined) => Boolean(agent) && evaluateAgentInvokability(agent!, org).invokable;

  const assignee = byId.get(input.assigneeAgentId);
  if (invokable(assignee)) return { agentId: input.assigneeAgentId, fallbackFrom: null, fallbackKind: null };
  // A paused assignee is a deliberate decision: its routines stay paused with it.
  if (assignee?.status === "paused") return { agentId: input.assigneeAgentId, fallbackFrom: null, fallbackKind: null };

  const seen = new Set<string>([input.assigneeAgentId]);
  let cursor = assignee?.reportsTo ? byId.get(assignee.reportsTo) : undefined;
  while (cursor && !seen.has(cursor.id) && seen.size < 25) {
    if (invokable(cursor)) return { agentId: cursor.id, fallbackFrom: input.assigneeAgentId, fallbackKind: "manager" };
    seen.add(cursor.id);
    cursor = cursor.reportsTo ? byId.get(cursor.reportsTo) : undefined;
  }
  const leads = roster
    .filter((agent) => agent.id !== input.assigneeAgentId && (agent.role === "ceo" || /^direzione/i.test(agent.name)) && invokable(agent))
    .sort((a, b) => Number(b.role === "ceo") - Number(a.role === "ceo") || a.createdAt.getTime() - b.createdAt.getTime());
  return leads[0] ? { agentId: leads[0].id, fallbackFrom: input.assigneeAgentId, fallbackKind: "ceo" } : null;
}
