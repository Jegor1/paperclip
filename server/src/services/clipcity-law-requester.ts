import { and, eq, ne } from "drizzle-orm";
import { agents, issues, type Db } from "@paperclipai/db";

/** A lawyer's task is commissioned by the assignee of its same-company parent task. */
export async function clipcityLawRequester(db: Db, companyId: string, issue: typeof issues.$inferSelect, lawyerAgentId: string): Promise<string> {
  if (issue.companyId !== companyId || issue.assigneeAgentId !== lawyerAgentId || !issue.parentId) {
    throw new Error("law_search requires a verified task assignment");
  }
  const [requester] = await db.select({ id: agents.id }).from(issues)
    .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, companyId), ne(agents.status, "terminated")))
    .where(and(eq(issues.id, issue.parentId), eq(issues.companyId, companyId), ne(agents.id, lawyerAgentId)))
    .limit(1);
  if (!requester) throw new Error("law_search requires an assigned parent task with a distinct requester");
  return requester.id;
}
