import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  agents,
  documentRevisions,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";

/**
 * Events that prove the run acted. Finalization writes bookkeeping events on
 * every run (adapter.invoke, instruction_save, lifecycle, run.phase.timing,
 * run.presentation.resolved, run.startup.step, duplex transport), so the proof
 * is a positive list, never "anything outside the bookkeeping list".
 */
export const PROVIDER_ACTION_EVENT_TYPES = [
  "tool.execution.started",
  "tool.execution.progressed",
  "tool.execution.completed",
  "item.completed",
  "item.delta",
  "delegation.started",
  "delegation.updated",
  "delegation.completed",
  "workspace.change.updated",
  "workspace.diff.recorded",
  "workspace.file.referenced",
  "artifact.generated",
  "research.completed",
  "call_completed",
  "call_failed",
  "approval_requested",
  "semantic_tool.input",
  "runtime_request.created",
];

type Run = typeof heartbeatRuns.$inferSelect;

const USAGE_PROOF_ADAPTERS = new Set(["codex_local", "claude_local"]);

/** Raw usage fields must be present and exactly 0; missing fields prove nothing. */
function rawUsageIsZero(usageJson: unknown): boolean {
  if (!usageJson || typeof usageJson !== "object" || Array.isArray(usageJson)) return false;
  const usage = usageJson as Record<string, unknown>;
  const fields: string[][] = [
    ["inputTokens", "input_tokens"],
    ["cachedInputTokens", "cached_input_tokens"],
    ["outputTokens", "output_tokens"],
  ];
  return fields.every((names) => names.some((name) => usage[name] === 0));
}

/**
 * AGE-8770: a quota refusal that did nothing. Only codex_local and claude_local
 * report reliable zero usage; the run must also have produced no events beyond
 * bookkeeping, comments, documents, work products or workspace operations
 * (same evidence as the run liveness classifier, with a positive event list).
 */
export async function providerQuotaRunDidNoWork(db: Db, run: Run): Promise<boolean> {
  if (run.errorCode !== "provider_quota" || !rawUsageIsZero(run.usageJson)) return false;
  const [agent] = await db
    .select({ adapterType: agents.adapterType })
    .from(agents)
    .where(and(eq(agents.companyId, run.companyId), eq(agents.id, run.agentId)));
  if (!agent || !USAGE_PROOF_ADAPTERS.has(agent.adapterType)) return false;
  const [row] = await db.execute<{ activity: number }>(sql`select (
    (select count(*) from ${heartbeatRunEvents}
      where ${heartbeatRunEvents.companyId} = ${run.companyId} and ${heartbeatRunEvents.runId} = ${run.id}
        and ${inArray(heartbeatRunEvents.eventType, PROVIDER_ACTION_EVENT_TYPES)})
    + (select count(*) from ${issueComments}
      where ${issueComments.companyId} = ${run.companyId} and ${issueComments.createdByRunId} = ${run.id}
        and ${isNull(issueComments.deletedAt)})
    + (select count(*) from ${documentRevisions}
      where ${documentRevisions.companyId} = ${run.companyId} and ${documentRevisions.createdByRunId} = ${run.id})
    + (select count(*) from ${issueWorkProducts}
      where ${issueWorkProducts.companyId} = ${run.companyId} and ${issueWorkProducts.createdByRunId} = ${run.id})
    + (select count(*) from ${workspaceOperations}
      where ${workspaceOperations.companyId} = ${run.companyId} and ${workspaceOperations.heartbeatRunId} = ${run.id})
  )::int as activity`);
  return Number(row?.activity ?? 1) === 0;
}
