import { and, eq } from "drizzle-orm";
import { getAgentWorkEligibility } from "@paperclipai/shared";
import { agents, issues, projects, type Db } from "@paperclipai/db";

type Reader = Pick<Db, "select">;

/** Route orphaned work to the nearest available department owner. */
export async function resolveIssueFallbackAssignee(db: Reader, input: {
  companyId: string;
  projectId?: string | null;
  parentId?: string | null;
  createdByAgentId?: string | null;
  previousAssigneeAgentId?: string | null;
  excludeAgentId?: string | null;
}): Promise<string | null> {
  const companyAgents = await db.select({
    id: agents.id,
    companyId: agents.companyId,
    name: agents.name,
    status: agents.status,
    reportsTo: agents.reportsTo,
    role: agents.role,
  }).from(agents).where(eq(agents.companyId, input.companyId));
  const byId = new Map(companyAgents.map((agent) => [agent.id, agent]));
  const project = input.projectId
    ? await db.select({ leadAgentId: projects.leadAgentId }).from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null)
    : null;
  const parent = input.parentId
    ? await db.select({ assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.id, input.parentId), eq(issues.companyId, input.companyId)))
      .then((rows) => rows[0] ?? null)
    : null;
  const managerOf = (id?: string | null) => id ? byId.get(id)?.reportsTo ?? null : null;
  const candidateIds = [
    managerOf(input.previousAssigneeAgentId),
    project?.leadAgentId,
    managerOf(parent?.assigneeAgentId),
    parent?.assigneeAgentId,
    managerOf(input.createdByAgentId),
    ...companyAgents.filter((agent) => agent.role === "ceo" && !agent.reportsTo).map((agent) => agent.id),
    input.createdByAgentId,
  ];
  for (const id of new Set(candidateIds)) {
    if (!id || id === input.excludeAgentId) continue;
    const agent = byId.get(id);
    if (agent && getAgentWorkEligibility({ agent, agents: companyAgents }).invokable) return id;
  }
  return null;
}
