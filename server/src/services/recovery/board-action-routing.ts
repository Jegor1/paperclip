import { and, eq, sql } from "drizzle-orm";
import { agents, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { authorizationService } from "../authorization.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { isHeartbeatWakeOnDemandEnabled } from "../heartbeat-policy.js";
import { issueService } from "../issues.js";
import { budgetService } from "../budgets.js";
import { RECOVERY_ORIGIN_KINDS } from "./origins.js";
import { escalateDeliberateWaitAction, internalDeadlineOf } from "./deliberate-wait-deadline.js";
import { withRecoveryContext } from "./status-only-context.js";

const ROUTING_MARKER = "board_recovery_triage_v1";
const ROUTING_DEADLINE_MS = 60 * 60_000;
const REFUSED_WAKE_RETRY_MS = 60_000;
export const BOARD_RECOVERY_TRIAGE_WAKE_REASON = "recovery_action_triage";

type Action = typeof issueRecoveryActions.$inferSelect;
export type BoardRecoverySourceIssue = Pick<typeof issues.$inferSelect,
  "id" | "companyId" | "identifier" | "title" | "status" | "projectId" | "parentId" |
  "goalId" | "billingCode" | "assigneeAgentId" | "assigneeUserId" | "responsibleUserId">;

type EnqueueTriageWake = (agentId: string, options: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  contextSnapshot: Record<string, unknown>;
  requestedByActorType: "system";
  requestedByActorId: string;
  allowRunCoalescing: false;
}) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function dispositionInstruction(action: Action): string {
  if (action.cause === "unattended_work_limit_reached") {
    return "The source reached its unattended-work limit. Keep it stopped; inspect the run history and record a manual decision or a safe repair. Do not retry it automatically.";
  }
  if (action.cause === "configuration_incomplete") {
    return "Inspect the missing adapter or workspace configuration, identify who can repair it, and record a disposition before the source runs again.";
  }
  if (action.kind === "stranded_assigned_issue") {
    return "Inspect why the assigned task has no live execution path, then repair its path, reassign it, or record a deliberate wait with a target.";
  }
  return action.nextAction;
}

export function isBoardRecoveryRoutingCandidate(action: Action): boolean {
  if (action.kind === "deliberate_wait_without_target" || action.cause === "adapter_failed") return false;
  if (action.status !== "active" && action.status !== "escalated") return false;
  if (action.ownerType === "agent") return record(action.evidence).boardRecoveryRouting === ROUTING_MARKER;
  return action.ownerType === "board";
}

/**
 * One owner for board-action routing. The action row is durable truth; the
 * recovery-work coordinator reconstructs its deadline on startup. The wake is
 * bound to a separate triage task, so it cannot claim or execute the source.
 */
export async function reconcileBoardRecoveryRoute(
  db: Db,
  action: Action,
  issue: BoardRecoverySourceIssue,
  options: { enqueueWakeup?: EnqueueTriageWake; now?: Date; fallbackAgentId?: string | null } = {},
): Promise<number | null> {
  if (!isBoardRecoveryRoutingCandidate(action) || action.companyId !== issue.companyId || action.sourceIssueId !== issue.id) return null;
  if (issue.status === "done" || issue.status === "cancelled") return null;
  const now = options.now ?? new Date();
  const access = authorizationService(db);
  const budgets = budgetService(db);
  const canTriage = async (agentId: string) => {
    const [agent] = await db.select().from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, issue.companyId))).limit(1);
    if (!agent || !(await evaluateAgentInvokabilityFromDb(db, agent)).invokable || !isHeartbeatWakeOnDemandEnabled(agent)) return false;
    if (await budgets.getInvocationBlock(issue.companyId, agentId, { projectId: issue.projectId })) return false;
    const actor = { type: "agent" as const, agentId, companyId: issue.companyId };
    const resource = { type: "issue" as const, companyId: issue.companyId, issueId: issue.id,
      projectId: issue.projectId, parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
      responsibleUserId: issue.responsibleUserId, status: issue.status };
    const [read, mutate] = await Promise.all([
      access.decide({ actor, action: "issue:read", resource }),
      access.decide({ actor, action: "issue:mutate", resource }),
    ]);
    return read.allowed && mutate.allowed;
  };

  const currentDeadline = internalDeadlineOf(action);
  const routed = record(action.evidence).boardRecoveryRouting === ROUTING_MARKER;
  const [existingTriage] = action.recoveryIssueId
    ? await db.select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(eq(issues.id, action.recoveryIssueId),
        eq(issues.companyId, issue.companyId))).limit(1)
    : [];
  const triageClosed = action.ownerType === "agent" && existingTriage &&
    (existingTriage.status === "done" || existingTriage.status === "cancelled");
  const ownerStillValid = action.ownerType === "agent" && action.ownerAgentId
    ? await canTriage(action.ownerAgentId) : true;
  if (!routed || !currentDeadline || currentDeadline <= now || !ownerStillValid || triageClosed) {
    const changed = await escalateDeliberateWaitAction(db, { action, issue, reason: !routed
      ? "board_recovery_unrouted" : ownerStillValid ? "deadline_expired" : "owner_unavailable" }, {
      now,
      deadlineMs: ROUTING_DEADLINE_MS,
      fallbackAgentId: options.fallbackAgentId,
      includeProjectLead: true,
      wakeSourceAssigneeOnBoard: false,
      activityAction: "issue.board_recovery_routed",
      evidencePatch: { boardRecoveryRouting: ROUTING_MARKER },
      isAgentInvokable: canTriage,
      hasLiveTarget: async () => false,
      nextActionAgent: current => `Recovery owner: ${dispositionInstruction(current)}`,
      nextActionBoard: current => `Board operator: ${dispositionInstruction(current)}`,
    });
    if (!changed) return now.getTime() + REFUSED_WAKE_RETRY_MS;
    const [updated] = await db.select().from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId))).limit(1);
    if (!updated) return null;
    action = updated;
  }

  const deadlineAt = internalDeadlineOf(action)?.getTime() ?? now.getTime() + ROUTING_DEADLINE_MS;
  if (action.ownerType !== "agent" || !action.ownerAgentId) {
    if (existingTriage && existingTriage.status !== "done" && existingTriage.status !== "cancelled") {
      await issueService(db).update(existingTriage.id, { status: "cancelled", companyGuard: issue.companyId });
    }
    return deadlineAt;
  }
  let triageIssueId = existingTriage && !triageClosed && existingTriage.assigneeAgentId === action.ownerAgentId
    ? existingTriage.id : null;
  if (!triageIssueId) {
    const level = Number(record(record(action.evidence).escalation).level) || 1;
    const triage = await issueService(db).create(issue.companyId, {
      title: `Triage recovery for ${issue.identifier ?? issue.id}`,
      description: [
        `Recovery action ${action.id} for source task ${issue.identifier ?? issue.id}: ${issue.title}`,
        `Cause: ${action.cause}. ${action.nextAction}`,
        "Decide the recovery disposition. Do not execute or retry the source task from this triage task.",
        "", "## Verifica",
        `- Recovery action ${action.id} has an explicit recorded disposition or a scheduled board deadline; the source task assignee is unchanged.`,
      ].join("\n"),
      // Keep triage beside the source. A child would look like a new execution
      // path and prematurely resolve the source recovery during reconciliation.
      status: "todo", priority: "high", parentId: issue.parentId,
      projectId: issue.projectId, goalId: issue.goalId, billingCode: issue.billingCode,
      assigneeAgentId: action.ownerAgentId,
      originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
      originId: issue.id, originFingerprint: `board_recovery_triage:${action.id}:${level}`,
      idempotencyKey: `board_recovery_triage_issue:${action.id}:${level}`,
    });
    const [linked] = await db.update(issueRecoveryActions).set({ recoveryIssueId: triage.id, updatedAt: now })
      .where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId),
        eq(issueRecoveryActions.ownerType, "agent"), eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId)))
      .returning({ id: issueRecoveryActions.id });
    if (!linked) return now.getTime() + REFUSED_WAKE_RETRY_MS;
    if (existingTriage && existingTriage.status !== "done" && existingTriage.status !== "cancelled" && existingTriage.id !== triage.id) {
      await issueService(db).update(existingTriage.id, { status: "cancelled", companyGuard: issue.companyId });
    }
    triageIssueId = triage.id;
  }
  const policy = record(action.wakePolicy);
  if (policy.wakeQueuedAt && policy.recoveryIssueId === triageIssueId) return deadlineAt;
  if (!options.enqueueWakeup) return Math.min(deadlineAt, now.getTime() + REFUSED_WAKE_RETRY_MS);
  if (!(await canTriage(action.ownerAgentId))) return now.getTime() + REFUSED_WAKE_RETRY_MS;

  const level = Number(record(record(action.evidence).escalation).level) || 1;
  const context = withRecoveryContext({ issueId: triageIssueId, taskId: triageIssueId,
    wakeReason: BOARD_RECOVERY_TRIAGE_WAKE_REASON, recoveryActionId: action.id }, "status_only");
  const queued = await options.enqueueWakeup(action.ownerAgentId, {
    source: "automation", triggerDetail: "system", reason: BOARD_RECOVERY_TRIAGE_WAKE_REASON,
    idempotencyKey: `board_recovery_triage:${action.id}:${level}:${triageIssueId}`,
    payload: { issueId: triageIssueId, recoveryActionId: action.id }, contextSnapshot: context,
    requestedByActorType: "system", requestedByActorId: "board-recovery-routing",
    allowRunCoalescing: false,
  });
  if (!queued) return Math.min(deadlineAt, now.getTime() + REFUSED_WAKE_RETRY_MS);
  await db.update(issueRecoveryActions).set({
    wakePolicy: { ...policy, wakeQueuedAt: now.toISOString(), recoveryIssueId: triageIssueId }, updatedAt: now,
  }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId),
    eq(issueRecoveryActions.ownerType, "agent"), eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId),
    sql`${issueRecoveryActions.wakePolicy}->>'wakeQueuedAt' is null`));
  return deadlineAt;
}
