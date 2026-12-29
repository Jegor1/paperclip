import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { agents, clipcityObjects, issueComments, issues, projects, type Db } from "@paperclipai/db";
import { notFound } from "../errors.js";

/** Colour per task status in the tree (FR-027). */
export const STATUS_COLORS: Record<string, string> = {
  backlog: "#9aa0a6",
  todo: "#4285f4",
  in_progress: "#fbbc04",
  in_review: "#a142f4",
  blocked: "#ea4335",
  done: "#34a853",
  cancelled: "#5f6368",
};
const FALLBACK_COLOR = "#9aa0a6";
const CLOSED = new Set(["done", "cancelled"]);

export interface TreeNode {
  id: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  color: string;
  depth: number;
  assigneeAgentId: string | null;
}

type TreeRow = Omit<TreeNode, "color" | "depth">;

/** Depth-first order from `parentId`; orphans (parent outside the set) become roots. */
export function buildTree(rows: TreeRow[]): TreeNode[] {
  const ids = new Set(rows.map((r) => r.id));
  const children = new Map<string | null, TreeRow[]>();
  for (const r of rows) {
    const key = r.parentId && ids.has(r.parentId) ? r.parentId : null;
    children.set(key, [...(children.get(key) ?? []), r]);
  }
  const out: TreeNode[] = [];
  const seen = new Set<string>();
  const walk = (key: string | null, depth: number) => {
    for (const r of children.get(key) ?? []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({ ...r, color: STATUS_COLORS[r.status] ?? FALLBACK_COLOR, depth });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** Il lavoro privato o nascosto non si mostra nella città. */
const publicIssue = () => and(eq(issues.visibility, "open"), isNull(issues.hiddenAt));

export function clipcityDetailService(db: Db) {
  const treeColumns = {
    id: issues.id,
    parentId: issues.parentId,
    identifier: issues.identifier,
    title: issues.title,
    status: issues.status,
    assigneeAgentId: issues.assigneeAgentId,
    createdAt: issues.createdAt,
  };

  async function projectTree(companyId: string, projectId: string): Promise<{ nodes: TreeNode[] }> {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId), eq(projects.visibility, "open")));
    if (!project) throw notFound("Project not found");
    const rows = await db
      .select(treeColumns)
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.projectId, projectId), publicIssue()))
      .orderBy(asc(issues.createdAt), asc(issues.id));
    return { nodes: buildTree(rows.map(({ createdAt: _c, ...r }) => r)) };
  }

  async function taskDetail(companyId: string, issueId: string) {
    const [issue] = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        description: issues.description,
        status: issues.status,
        projectId: issues.projectId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), publicIssue()));
    if (!issue) throw notFound("Task not found");
    const messages = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        createdAt: issueComments.createdAt,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
      })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.companyId, companyId), isNull(issueComments.deletedAt)))
      .orderBy(asc(issueComments.createdAt), asc(issueComments.id));
    const [openProject] = issue.projectId
      ? await db.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, issue.projectId), eq(projects.companyId, companyId), eq(projects.visibility, "open")))
      : [];
    if (issue.projectId && !openProject) throw notFound("Task not found");
    const tree = issue.projectId ? await projectTree(companyId, issue.projectId) : { nodes: buildTree([{ ...issue, parentId: null }]) };
    return {
      issue,
      messages: messages.map((m) => ({
        id: m.id,
        body: m.body,
        createdAt: m.createdAt,
        author: m.authorAgentId ? { type: "agent", id: m.authorAgentId } : { type: "user", id: m.authorUserId },
      })),
      tree,
    };
  }

  async function interior(companyId: string, objectId: string) {
    const [object] = await db
      .select({ id: clipcityObjects.id, kind: clipcityObjects.kind, entityType: clipcityObjects.entityType, entityId: clipcityObjects.entityId })
      .from(clipcityObjects)
      .where(and(eq(clipcityObjects.id, objectId), eq(clipcityObjects.companyId, companyId), isNull(clipcityObjects.demolishedAt)));
    if (!object) throw notFound("Building not found");

    const scope =
      object.entityType === "agent" && object.entityId
        ? eq(issues.assigneeAgentId, object.entityId)
        : object.entityType === "project" && object.entityId
          ? eq(issues.projectId, object.entityId)
          : null;
    const rows = scope
      ? await db
          .select({ ...treeColumns, projectId: issues.projectId })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), publicIssue(), scope))
          .orderBy(asc(issues.createdAt), asc(issues.id))
      : [];

    const agentIds = new Set<string>();
    if (object.entityType === "agent" && object.entityId) agentIds.add(object.entityId);
    for (const r of rows) if (!CLOSED.has(r.status) && r.assigneeAgentId) agentIds.add(r.assigneeAgentId);
    const staff = agentIds.size
      ? await db
          .select({ id: agents.id, name: agents.name, role: agents.role, status: agents.status })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, [...agentIds])))
          .orderBy(asc(agents.name), asc(agents.id))
      : [];

    const progress = new Map<string, { projectId: string; done: number; total: number }>();
    for (const r of rows) {
      if (!r.projectId || r.status === "cancelled") continue;
      const p = progress.get(r.projectId) ?? { projectId: r.projectId, done: 0, total: 0 };
      p.total += 1;
      if (r.status === "done") p.done += 1;
      progress.set(r.projectId, p);
    }
    return {
      kit: object.kind,
      stations: staff.map((a) => ({ agentId: a.id, name: a.name, role: a.role, status: a.status })),
      // construction sites: work that is open and held up
      sites: rows
        .filter((r) => r.status === "blocked")
        .map((r) => ({ id: r.id, identifier: r.identifier, title: r.title, status: r.status, color: STATUS_COLORS[r.status] ?? FALLBACK_COLOR })),
      progress: [...progress.values()],
    };
  }

  return { projectTree, taskDetail, interior };
}
