// AGE-7228 (AGE-2580). The named approver of a verification change is not the
// task assignee, so its `verification_change_requested` wake used to be
// cancelled as `issue_assignee_changed`. The request then stayed pending and the
// requester's task kept an "approval" wait nobody could ever settle. Dispatch
// admits that wake while the request is still pending; recovery re-wakes the
// approver a bounded number of times when its wake was lost.
import { and, count, eq, gte, inArray, isNull, max, notInArray, sql } from "drizzle-orm";
import { agentWakeupRequests, approvals, heartbeatRuns, issueApprovals, issues, type Db } from "@paperclipai/db";
import { VERIFICATION_APPROVAL_TYPE } from "./issue-verification.js";

export const VERIFICATION_APPROVER_WAKE_REASON = "verification_change_requested";
/** Wakes per request, the original one included. */
export const VERIFICATION_APPROVER_MAX_WAKES = 3;
export const VERIFICATION_APPROVER_REWAKE_COOLDOWN_MS = 15 * 60_000;

const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution"];
const LIVE_RUN_STATUSES = ["queued", "scheduled_retry", "running"];

const approverAgentIdSql = sql<string | null>`${approvals.payload} -> 'approvatoreIndicato' ->> 'agentId'`;

/** True only for the agent named by a still-pending verification change on this task. */
export async function isPendingVerificationApprover(
  db: Db,
  input: { companyId: string; issueId: string; agentId: string },
): Promise<boolean> {
  const rows = await db
    .select({ id: approvals.id })
    .from(issueApprovals)
    .innerJoin(approvals, and(eq(issueApprovals.approvalId, approvals.id), eq(issueApprovals.companyId, approvals.companyId)))
    .where(and(
      eq(issueApprovals.companyId, input.companyId),
      eq(issueApprovals.issueId, input.issueId),
      eq(approvals.type, VERIFICATION_APPROVAL_TYPE),
      eq(approvals.status, "pending"),
      sql`${approverAgentIdSql} = ${input.agentId}`,
    ))
    .limit(1);
  return rows.length > 0;
}

export function decideVerificationApproverRewake(input: {
  now: Date;
  requestedAt: Date;
  wakes: number;
  lastWakeAt: Date | null;
  hasLivePath: boolean;
}): { kind: "skip"; reason: "live_path" | "exhausted" | "cooldown" } | { kind: "wake"; attempt: number } {
  if (input.hasLivePath) return { kind: "skip", reason: "live_path" };
  if (input.wakes >= VERIFICATION_APPROVER_MAX_WAKES) return { kind: "skip", reason: "exhausted" };
  const since = Math.max(input.requestedAt.getTime(), input.lastWakeAt?.getTime() ?? 0);
  if (input.now.getTime() - since < VERIFICATION_APPROVER_REWAKE_COOLDOWN_MS) return { kind: "skip", reason: "cooldown" };
  return { kind: "wake", attempt: input.wakes + 1 };
}

type ApproverWakeup = (
  agentId: string,
  opts: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system";
    requestedByActorId: null;
    contextSnapshot: Record<string, unknown>;
  },
) => Promise<unknown | null>;

/**
 * Re-wakes the named approver of pending verification changes whose wake was
 * lost. It never touches the requester, the task status or the approval: once
 * the bounded wakes are spent the request stays in the board Inbox.
 */
export async function reconcileStrandedVerificationApprovers(
  db: Db,
  input: { enqueueWakeup: ApproverWakeup; now?: Date },
): Promise<{ woken: number; approvalIds: string[] }> {
  const now = input.now ?? new Date();
  const pending = await db
    .select({
      approvalId: approvals.id,
      companyId: approvals.companyId,
      requestedAt: approvals.createdAt,
      issueId: issueApprovals.issueId,
      approverAgentId: approverAgentIdSql,
    })
    .from(approvals)
    .innerJoin(issueApprovals, and(eq(issueApprovals.approvalId, approvals.id), eq(issueApprovals.companyId, approvals.companyId)))
    .innerJoin(issues, and(eq(issues.id, issueApprovals.issueId), eq(issues.companyId, issueApprovals.companyId)))
    .where(and(
      eq(approvals.type, VERIFICATION_APPROVAL_TYPE),
      eq(approvals.status, "pending"),
      notInArray(issues.status, ["done", "cancelled"]),
      isNull(issues.hiddenAt),
      sql`${approverAgentIdSql} is not null`,
    ));

  const result = { woken: 0, approvalIds: [] as string[] };
  for (const request of pending) {
    const approverAgentId = request.approverAgentId;
    if (!approverAgentId) continue;
    const wakeScope = and(
      eq(agentWakeupRequests.companyId, request.companyId),
      eq(agentWakeupRequests.agentId, approverAgentId),
      eq(agentWakeupRequests.reason, VERIFICATION_APPROVER_WAKE_REASON),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${request.issueId}`,
      gte(agentWakeupRequests.createdAt, request.requestedAt),
    );
    const [[wakes], [liveWake], [liveRun]] = await Promise.all([
      db.select({ total: count(), last: max(agentWakeupRequests.createdAt) }).from(agentWakeupRequests).where(wakeScope),
      db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, request.companyId),
        eq(agentWakeupRequests.agentId, approverAgentId),
        inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${request.issueId}`,
      )).limit(1),
      db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, request.companyId),
        eq(heartbeatRuns.agentId, approverAgentId),
        inArray(heartbeatRuns.status, LIVE_RUN_STATUSES),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${request.issueId}`,
      )).limit(1),
    ]);
    const decision = decideVerificationApproverRewake({
      now,
      requestedAt: request.requestedAt,
      wakes: Number(wakes?.total ?? 0),
      lastWakeAt: wakes?.last ? new Date(wakes.last) : null,
      hasLivePath: Boolean(liveWake || liveRun),
    });
    if (decision.kind !== "wake") continue;
    // The key claims this attempt: when two passes race on the same count,
    // agent_wakeup_requests_verification_approver_rewake_uq refuses the second
    // insert and its enqueue rolls back, so it is not counted as woken.
    const queued = await input.enqueueWakeup(approverAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: VERIFICATION_APPROVER_WAKE_REASON,
      payload: { issueId: request.issueId, approvalId: request.approvalId },
      idempotencyKey: `verification_change_approver:${request.approvalId}:${decision.attempt}`,
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: {
        source: "issue.verification_change_approver_recovery",
        issueId: request.issueId,
        taskId: request.issueId,
        approvalId: request.approvalId,
        wakeReason: VERIFICATION_APPROVER_WAKE_REASON,
      },
    }).then((run) => run != null, () => false);
    if (!queued) continue;
    result.woken += 1;
    result.approvalIds.push(request.approvalId);
  }
  return result;
}
