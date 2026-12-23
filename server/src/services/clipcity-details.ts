import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { agents, clipcityCompanies, clipcityCompanyMembers, clipcityObjects, issueComments, issues, projects, type Db } from "@paperclipai/db";
import { notFound } from "../errors.js";

type TaskColor = "green" | "yellow" | "red" | "gray";
const color = (status: string): TaskColor => status === "done" ? "green" : status === "blocked" ? "red" : ["in_progress", "in_review"].includes(status) ? "yellow" : "gray";

/** Read-only details for the board. Every query is company scoped and excludes hidden/private work. */
export function clipcityDetailsService(db: Db) {
  async function getTree(companyId: string, projectId: string) {
    const [project] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), eq(projects.companyId, companyId), eq(projects.visibility, "open"), isNull(projects.archivedAt)));
    if (!project) throw notFound("Project not found");
    const rows = await db.select({ id: issues.id, parentId: issues.parentId, title: issues.title, status: issues.status, identifier: issues.identifier, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(eq(issues.companyId, companyId), eq(issues.projectId, projectId), eq(issues.visibility, "open"), isNull(issues.hiddenAt)))
      .orderBy(asc(issues.createdAt), asc(issues.id));
    const visible = new Set(rows.map((row) => row.id));
    const nodes = rows.map((row) => ({ ...row, parentId: row.parentId && visible.has(row.parentId) ? row.parentId : null, color: color(row.status) }));
    return { nodes, progress: { done: rows.filter((row) => row.status === "done").length, total: rows.length } };
  }

  async function getInterior(companyId: string, objectId: string) {
    const [object] = await db.select({ id: clipcityObjects.id, kind: clipcityObjects.kind, entityType: clipcityObjects.entityType, entityId: clipcityObjects.entityId })
      .from(clipcityObjects).where(and(eq(clipcityObjects.id, objectId), eq(clipcityObjects.companyId, companyId), isNull(clipcityObjects.demolishedAt)));
    if (!object) throw notFound("Building not found");

    const officeStations = object.entityType === "agent" && object.entityId
      ? await db.select({ agentId: agents.id, name: agents.name, role: agents.role })
        .from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, object.entityId))).orderBy(asc(agents.id))
      : [];

    const factoryKinds = ["factory", "personal_factory", "product_tower"];
    if (!factoryKinds.includes(object.kind)) return { kit: object.kind, stations: officeStations, sites: [], progress: [] };
    const companies = await db.select({ id: clipcityCompanies.id, kind: clipcityCompanies.kind, projectId: clipcityCompanies.projectId, clientId: clipcityCompanies.clientId })
      .from(clipcityCompanies).where(and(eq(clipcityCompanies.companyId, companyId), isNotNull(clipcityCompanies.projectId)));
    const matchingCompanies = companies.filter((row) =>
      object.kind === "product_tower" ? row.kind === "product_tower" && row.projectId === object.entityId
        : object.kind === "personal_factory" ? row.kind === "personal_factory"
          : row.kind === "client_factory" && row.clientId === object.entityId,
    );
    const projectIds = [...new Set(matchingCompanies.map((row) => row.projectId!))];
    const stations = matchingCompanies.length
      ? await db.select({ agentId: agents.id, name: agents.name, role: agents.role })
        .from(clipcityCompanyMembers).innerJoin(agents, and(eq(agents.id, clipcityCompanyMembers.agentId), eq(agents.companyId, companyId)))
        .where(and(eq(clipcityCompanyMembers.companyId, companyId), inArray(clipcityCompanyMembers.cityCompanyId, matchingCompanies.map((row) => row.id))))
        .orderBy(asc(agents.name), asc(agents.id))
      : [];
    if (!projectIds.length) return { kit: object.kind, stations, sites: [], progress: [] };
    const publicProjects = await db.select({ id: projects.id, name: projects.name })
      .from(projects).where(and(eq(projects.companyId, companyId), eq(projects.visibility, "open"), isNull(projects.archivedAt), inArray(projects.id, projectIds)))
      .orderBy(asc(projects.name), asc(projects.id));
    const sites = publicProjects.map((project) => ({ projectId: project.id, title: project.name }));
    const tasks = sites.length ? await db.select({ projectId: issues.projectId, status: issues.status })
      .from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.projectId, sites.map((site) => site.projectId)), eq(issues.visibility, "open"), isNull(issues.hiddenAt))) : [];
    const counts = new Map<string, { done: number; total: number }>();
    for (const task of tasks) {
      if (!task.projectId) continue;
      const count = counts.get(task.projectId) ?? { done: 0, total: 0 };
      count.total++;
      if (task.status === "done") count.done++;
      counts.set(task.projectId, count);
    }
    const progress = sites.map((site) => ({ projectId: site.projectId, ...(counts.get(site.projectId) ?? { done: 0, total: 0 }) }));
    return { kit: object.kind, stations, sites, progress };
  }

  async function getTaskDetail(companyId: string, issueId: string) {
    const [issue] = await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title, description: issues.description, status: issues.status, projectId: issues.projectId, parentId: issues.parentId, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), eq(issues.visibility, "open"), isNull(issues.hiddenAt)));
    if (!issue) throw notFound("Task not found");
    const tree = issue.projectId ? await getTree(companyId, issue.projectId) : { nodes: [], progress: { done: 0, total: 0 } };
    const messages = await db.select({ id: issueComments.id, body: issueComments.body, authorAgentId: issueComments.authorAgentId, authorUserId: issueComments.authorUserId, createdAt: issueComments.createdAt })
      .from(issueComments).where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt)))
      .orderBy(asc(issueComments.createdAt), asc(issueComments.id));
    return { issue, messages, tree };
  }

  return { getInterior, getTree, getTaskDetail };
}
