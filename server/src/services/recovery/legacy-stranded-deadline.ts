import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, issueRecoveryActions, issues } from "@paperclipai/db";

// Old gap-owner actions were created without a deadline or an attempt budget.
// Give the existing owner one fresh, status-only turn, then pass the unresolved
// action to that owner's manager. The source assignee is never changed here.
export const LEGACY_STRANDED_DEADLINE_MS = 2 * 60 * 60 * 1000;
export const LEGACY_STRANDED_WAKE_POLICY = "bounded_legacy_stranded_owner";

type Action = typeof issueRecoveryActions.$inferSelect;
type Issue = Pick<typeof issues.$inferSelect, "id" | "companyId" | "assigneeAgentId">;

export type LegacyStrandedDeadlineOptions = {
  now?: Date;
  isAgentInvokable: (agentId: string) => Promise<boolean>;
  wakeOwner: (agentId: string, input: { issue: Issue; action: Action; level: number }) => Promise<unknown>;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function isLegacyStrandedRecoveryAction(action: Action) {
  return action.kind === "stranded_assigned_issue" &&
    (action.cause === "stranded_assigned_issue" || action.cause === "retry_budget_spent_without_action") &&
    action.ownerType === "agent" && Boolean(action.ownerAgentId) &&
    (action.status === "active" ||
      (action.status === "escalated" && record(action.wakePolicy).type === LEGACY_STRANDED_WAKE_POLICY));
}

export async function reconcileLegacyStrandedDeadline(
  db: Db,
  action: Action,
  issue: Issue,
  options: LegacyStrandedDeadlineOptions,
): Promise<"skipped" | "woken" | "escalated"> {
  if (!isLegacyStrandedRecoveryAction(action) || action.companyId !== issue.companyId || action.sourceIssueId !== issue.id) return "skipped";
  const now = options.now ?? new Date();
  const policy = record(action.wakePolicy);
  if (policy.type !== LEGACY_STRANDED_WAKE_POLICY) {
    if (action.timeoutAt || action.maxAttempts !== null) return "skipped";
    const [armed] = await db.update(issueRecoveryActions).set({
      timeoutAt: new Date(now.getTime() + LEGACY_STRANDED_DEADLINE_MS),
      maxAttempts: action.attemptCount + 2,
      attemptCount: action.attemptCount + 1,
      wakePolicy: { type: LEGACY_STRANDED_WAKE_POLICY, level: 0 },
      nextAction: "Recovery owner: inspect the latest run and restore an explicit source-task path. Do not replay an uncertain external effect. This action escalates to your manager at its deadline.",
      evidence: { ...record(action.evidence), legacyStrandedRecovery: { armedAt: now.toISOString(), originalOwnerAgentId: action.ownerAgentId } },
      updatedAt: now,
    }).where(and(
      eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, issue.companyId),
      eq(issueRecoveryActions.status, action.status), eq(issueRecoveryActions.ownerType, "agent"),
      eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId!),
      isNull(issueRecoveryActions.timeoutAt), isNull(issueRecoveryActions.maxAttempts),
    )).returning();
    if (!armed) return "skipped";
    action = armed;
  }

  const currentPolicy = record(action.wakePolicy);
  const level = typeof currentPolicy.level === "number" ? currentPolicy.level : 0;
  if (level > 1) return "skipped";

  if (action.timeoutAt && action.timeoutAt <= now && level === 0) {
    const [owner] = await db.select({ reportsTo: agents.reportsTo }).from(agents)
      .where(and(eq(agents.id, action.ownerAgentId!), eq(agents.companyId, action.companyId))).limit(1);
    const managerId = owner?.reportsTo ?? null;
    const [manager] = managerId ? await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, managerId), eq(agents.companyId, action.companyId))).limit(1) : [];
    const nextOwnerId = manager && await options.isAgentInvokable(manager.id) ? manager.id : null;
    const [escalated] = await db.update(issueRecoveryActions).set({
      status: "escalated",
      ownerType: nextOwnerId ? "agent" : "board",
      ownerAgentId: nextOwnerId,
      ownerUserId: null,
      previousOwnerAgentId: action.ownerAgentId,
      timeoutAt: new Date(now.getTime() + LEGACY_STRANDED_DEADLINE_MS),
      attemptCount: action.attemptCount + 1,
      wakePolicy: nextOwnerId ? { type: LEGACY_STRANDED_WAKE_POLICY, level: 1 } : { type: "board_escalation", reason: "legacy_stranded_deadline_expired" },
      nextAction: nextOwnerId
        ? "Manager: inspect the recovery-owner run and choose an explicit source-task disposition. The automatic recovery budget is exhausted."
        : "No invokable manager could take the expired recovery action. Choose an explicit source-task disposition.",
      evidence: { ...record(action.evidence), legacyStrandedRecovery: { ...record(record(action.evidence).legacyStrandedRecovery), escalatedAt: now.toISOString(), escalatedFromAgentId: action.ownerAgentId, escalatedToAgentId: nextOwnerId } },
      updatedAt: now,
    }).where(and(
      eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId),
      eq(issueRecoveryActions.status, "active"), eq(issueRecoveryActions.ownerType, "agent"),
      eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId!), eq(issueRecoveryActions.timeoutAt, action.timeoutAt),
    )).returning();
    if (!escalated) return "skipped";
    await db.insert(activityLog).values({ companyId: action.companyId, actorType: "system", actorId: "recovery",
      agentId: null, runId: null, action: "issue.legacy_stranded_deadline_escalated",
      entityType: "issue_recovery_action", entityId: action.id,
      details: { sourceIssueId: issue.id, fromAgentId: action.ownerAgentId, toAgentId: nextOwnerId, latestRunErrorCode: record(action.evidence).latestRunErrorCode },
    });
    if (nextOwnerId) {
      const wake = await options.wakeOwner(nextOwnerId, { issue, action: escalated, level: 1 });
      if (wake) await db.update(issueRecoveryActions).set({
        wakePolicy: { type: LEGACY_STRANDED_WAKE_POLICY, level: 1, wakeQueuedAt: now.toISOString() },
        updatedAt: now,
      }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId),
        eq(issueRecoveryActions.status, "escalated"), eq(issueRecoveryActions.ownerAgentId, nextOwnerId)));
    }
    return "escalated";
  }

  if (action.timeoutAt && action.timeoutAt <= now) return "skipped";
  if (currentPolicy.wakeQueuedAt) return "skipped";
  const wake = await options.wakeOwner(action.ownerAgentId!, { issue, action, level });
  if (!wake) return "skipped";
  await db.update(issueRecoveryActions).set({
    wakePolicy: { ...currentPolicy, wakeQueuedAt: now.toISOString() },
    updatedAt: now,
  }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.companyId, action.companyId),
    eq(issueRecoveryActions.status, action.status), eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId!)));
  return "woken";
}
