import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, heartbeatRuns, issueRecoveryActions, issues, projects } from "@paperclipai/db";

// AGE-7180. A `deliberate_wait_without_target` action always has a responsible
// agent and a persisted internal deadline. When the deadline passes without a
// valid target on the source issue, the server moves the action to the owner's
// reportsTo (then the configured fallback agent), with an explicit nextAction.
// It never mutates the source issue and never replays an uncertain outcome.

export const DELIBERATE_WAIT_KIND = "deliberate_wait_without_target";
export const DELIBERATE_WAIT_DEADLINE_MS = 15 * 60 * 1000;
export const DELIBERATE_WAIT_ESCALATION_POLICY = "deadline_escalation";
const ACTIVE_STATUSES = ["active", "escalated"] as const;
const MAX_CHAIN_DEPTH = 10;

type ActionRow = typeof issueRecoveryActions.$inferSelect;
type IssueRow = Omit<typeof issues.$inferSelect, "description"> & { description?: string | null };
type EscalationIssue = Pick<typeof issues.$inferSelect, "id" | "companyId" | "assigneeAgentId" | "projectId">;

export type DeliberateWaitDeadlineOptions = {
  companyId?: string;
  now?: Date;
  deadlineMs?: number;
  fallbackAgentId?: string | null;
  /** Source-scoped board recovery may use the project lead after reportsTo. */
  includeProjectLead?: boolean;
  /** A triage wake must never restart the source task merely because routing failed. */
  wakeSourceAssigneeOnBoard?: boolean;
  nextActionAgent?: (action: ActionRow) => string;
  nextActionBoard?: (action: ActionRow) => string;
  evidencePatch?: Record<string, unknown>;
  activityAction?: string;
  isAgentInvokable: (agentId: string) => Promise<boolean>;
  hasLiveTarget: (issue: IssueRow, action: ActionRow) => Promise<boolean>;
  wakeOwner?: (agentId: string, input: { issue: EscalationIssue; action: ActionRow; level: number }) => Promise<void>;
};

export type DeliberateWaitSweepResult = {
  armed: number;
  waiting: number;
  covered: number;
  resolved: number;
  escalated: number;
  issueIds: string[];
};

const NEXT_ACTION_AGENT =
  "Choose and record an explicit disposition for the source issue (done, cancelled, blocked with a `Blocked by` issue, a typed waiting state or a monitor, or an assignee change). " +
  "The previous owner let the internal deadline expire without a valid target; do not replay an external effect whose outcome is uncertain.";
const NEXT_ACTION_BOARD =
  "No invokable agent could take this action (no reportsTo and no configured fallback agent). " +
  "Inspect the evidence, then choose and record an explicit disposition for the source issue: repair, retry the original owner, reassign it, or resolve it.";

function readDate(value: unknown): Date | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function internalDeadlineOf(action: Pick<ActionRow, "evidence" | "timeoutAt">): Date | null {
  return readDate(asRecord(action.evidence).internalDeadlineAt) ?? action.timeoutAt ?? null;
}

async function scheduledRunStatus(db: Db, action: ActionRow): Promise<string | null> {
  const runId = asRecord(action.wakePolicy).scheduledRunId;
  if (typeof runId !== "string") return null;
  const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, action.companyId))).limit(1);
  return run?.status ?? null;
}

// Compare-and-swap on the fields every transition changes, so two servers
// sweeping at once produce one winner.
function sameState(action: ActionRow) {
  const prevDeadline = asRecord(action.evidence).internalDeadlineAt;
  return and(
    eq(issueRecoveryActions.id, action.id),
    eq(issueRecoveryActions.companyId, action.companyId),
    inArray(issueRecoveryActions.status, [...ACTIVE_STATUSES]),
    eq(issueRecoveryActions.ownerType, action.ownerType),
    action.ownerAgentId
      ? eq(issueRecoveryActions.ownerAgentId, action.ownerAgentId)
      : sql`${issueRecoveryActions.ownerAgentId} is null`,
    action.timeoutAt
      ? eq(issueRecoveryActions.timeoutAt, action.timeoutAt)
      : sql`${issueRecoveryActions.timeoutAt} is null`,
    typeof prevDeadline === "string"
      ? sql`${issueRecoveryActions.evidence} ->> 'internalDeadlineAt' = ${prevDeadline}`
      : sql`${issueRecoveryActions.evidence} ->> 'internalDeadlineAt' is null`,
  );
}

async function audit(db: Db, action: ActionRow, name: string, details: Record<string, unknown>) {
  await db.insert(activityLog).values({
    companyId: action.companyId,
    actorType: "system",
    actorId: "recovery",
    agentId: null,
    runId: null,
    action: name,
    entityType: "issue_recovery_action",
    entityId: action.id,
    details: { sourceIssueId: action.sourceIssueId, ...details },
  });
}

/** An escalation target must belong to the action's company (no cross-company owners or wakes). */
async function sameCompanyAgent(db: Db, agentId: string, companyId: string): Promise<boolean> {
  const [row] = await db.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
  return Boolean(row);
}

async function resolveEscalationTarget(
  db: Db,
  input: { companyId: string; fromAgentId: string | null; path: string[]; projectId?: string | null; includeProjectLead?: boolean; fallbackAgentId?: string | null },
  isAgentInvokable: (agentId: string) => Promise<boolean>,
): Promise<{ agentId: string; via: "reports_to" | "project_lead" | "fallback" } | null> {
  const seen = new Set(input.path);
  let current = input.fromAgentId;
  for (let depth = 0; current && depth < MAX_CHAIN_DEPTH; depth += 1) {
    seen.add(current);
    const [agent] = await db.select({ reportsTo: agents.reportsTo }).from(agents)
      .where(and(eq(agents.id, current), eq(agents.companyId, input.companyId))).limit(1);
    const manager = agent?.reportsTo ?? null;
    if (!manager) break;
    if (!seen.has(manager) && (await sameCompanyAgent(db, manager, input.companyId)) && (await isAgentInvokable(manager))) return { agentId: manager, via: "reports_to" };
    current = manager;
  }
  if (input.includeProjectLead && input.projectId) {
    const [project] = await db.select({ leadAgentId: projects.leadAgentId }).from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId))).limit(1);
    const leadId = project?.leadAgentId ?? null;
    if (leadId && !seen.has(leadId) && (await sameCompanyAgent(db, leadId, input.companyId)) && (await isAgentInvokable(leadId))) {
      return { agentId: leadId, via: "project_lead" };
    }
  }
  const fallback = input.fallbackAgentId ?? null;
  if (fallback && !seen.has(fallback) && (await sameCompanyAgent(db, fallback, input.companyId)) && (await isAgentInvokable(fallback))) {
    return { agentId: fallback, via: "fallback" };
  }
  return null;
}

// AGE-11246. When no agent can take the action it is parked on the board with
// a new deadline. Parking alone wakes nobody, so every park/re-arm also wakes the
// source issue's own assignee (if invokable) to choose a disposition.
async function wakeSourceAssignee(
  db: Db,
  input: { action: ActionRow; issue: EscalationIssue; reason: string },
  options: DeliberateWaitDeadlineOptions,
  level: number,
): Promise<void> {
  const assigneeId = input.issue.assigneeAgentId;
  if (!assigneeId || !options.wakeOwner) return;
  if (!(await sameCompanyAgent(db, assigneeId, input.action.companyId))) return;
  if (!(await options.isAgentInvokable(assigneeId))) return;
  await options.wakeOwner(assigneeId, { issue: input.issue, action: input.action, level });
}

/** Moves one overdue action to the next responsible agent. Returns true only for the caller that won the swap. */
export async function escalateDeliberateWaitAction(
  db: Db,
  input: { action: ActionRow; issue: EscalationIssue; reason: string },
  options: DeliberateWaitDeadlineOptions,
): Promise<boolean> {
  const { action, issue } = input;
  const now = options.now ?? new Date();
  const deadline = new Date(now.getTime() + (options.deadlineMs ?? DELIBERATE_WAIT_DEADLINE_MS));
  const evidence = asRecord(action.evidence);
  const previous = asRecord(evidence.escalation);
  const path = Array.isArray(previous.path) ? previous.path.filter((v): v is string => typeof v === "string") : [];
  const fromAgentId = action.ownerAgentId ?? action.returnOwnerAgentId ?? action.previousOwnerAgentId ?? issue.assigneeAgentId ?? null;
  const level = (typeof previous.level === "number" ? previous.level : 0) + 1;
  const nextPath = fromAgentId && !path.includes(fromAgentId) ? [...path, fromAgentId] : path;
  const target = await resolveEscalationTarget(
    db,
    { companyId: action.companyId, fromAgentId, path, projectId: issue.projectId,
      includeProjectLead: options.includeProjectLead, fallbackAgentId: options.fallbackAgentId },
    options.isAgentInvokable,
  );
  const escalation = { level, path: nextPath, reason: input.reason, at: now.toISOString(), via: target?.via ?? "board" };
  const nextEvidence = { ...evidence, ...options.evidencePatch, internalDeadlineAt: deadline.toISOString(), escalation };

  if (!target) {
    if (action.ownerType === "board" && readDate(evidence.internalDeadlineAt)) {
      // Already parked on the board with a deadline: only re-arm it.
      const [rearmed] = await db.update(issueRecoveryActions)
        .set({ evidence: nextEvidence, timeoutAt: deadline,
          nextAction: options.nextActionBoard?.(action) ?? action.nextAction, updatedAt: now })
        .where(sameState(action)).returning({ id: issueRecoveryActions.id });
      if (rearmed && options.activityAction) await audit(db, action, options.activityAction, {
        level, reason: input.reason, ownerType: "board", fromAgentId, deadline: deadline.toISOString(),
      });
      if (rearmed && options.wakeSourceAssigneeOnBoard !== false) await wakeSourceAssignee(db, input, options, level);
      return Boolean(rearmed);
    }
    const [updated] = await db.update(issueRecoveryActions).set({
      ownerType: "board", ownerAgentId: null, ownerUserId: null,
      previousOwnerAgentId: action.ownerAgentId ?? action.previousOwnerAgentId,
      evidence: nextEvidence, timeoutAt: deadline, nextAction: options.nextActionBoard?.(action) ?? NEXT_ACTION_BOARD,
      wakePolicy: { type: "board_escalation", reason: input.reason, preservesSourceAssignee: true },
      updatedAt: now,
    }).where(sameState(action)).returning({ id: issueRecoveryActions.id });
    if (!updated) return false;
    await audit(db, action, options.activityAction ?? "issue.deliberate_wait_deadline_escalated", {
      level, reason: input.reason, ownerType: "board", fromAgentId, deadline: deadline.toISOString(),
    });
    if (options.wakeSourceAssigneeOnBoard !== false) await wakeSourceAssignee(db, input, options, level);
    return true;
  }

  const [updated] = await db.update(issueRecoveryActions).set({
    status: "active", ownerType: "agent", ownerAgentId: target.agentId, ownerUserId: null,
    previousOwnerAgentId: action.ownerAgentId ?? action.previousOwnerAgentId,
    returnOwnerAgentId: action.returnOwnerAgentId ?? issue.assigneeAgentId ?? fromAgentId,
    evidence: nextEvidence, timeoutAt: deadline, nextAction: options.nextActionAgent?.(action) ?? NEXT_ACTION_AGENT,
    wakePolicy: { type: DELIBERATE_WAIT_ESCALATION_POLICY, level, reason: input.reason },
    maxAttempts: null, updatedAt: now,
  }).where(sameState(action)).returning({ id: issueRecoveryActions.id });
  if (!updated) return false;
  await audit(db, action, options.activityAction ?? "issue.deliberate_wait_deadline_escalated", {
    level, reason: input.reason, ownerType: "agent", fromAgentId, toAgentId: target.agentId,
    via: target.via, deadline: deadline.toISOString(),
  });
  if (target.via === "fallback") {
    await audit(db, action, "issue.deliberate_wait_fallback_owner", { fromAgentId, toAgentId: target.agentId, level });
  }
  await options.wakeOwner?.(target.agentId, { issue, action: { ...action, ownerAgentId: target.agentId }, level });
  return true;
}

export async function sweepDeliberateWaitDeadlines(
  db: Db,
  options: DeliberateWaitDeadlineOptions,
): Promise<DeliberateWaitSweepResult> {
  const now = options.now ?? new Date();
  const windowMs = options.deadlineMs ?? DELIBERATE_WAIT_DEADLINE_MS;
  const result: DeliberateWaitSweepResult = { armed: 0, waiting: 0, covered: 0, resolved: 0, escalated: 0, issueIds: [] };
  const rows = await db.select({ action: issueRecoveryActions, issue: issues }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, issueRecoveryActions.companyId)))
    .where(and(
      eq(issueRecoveryActions.kind, DELIBERATE_WAIT_KIND),
      inArray(issueRecoveryActions.status, [...ACTIVE_STATUSES]),
      options.companyId ? eq(issueRecoveryActions.companyId, options.companyId) : undefined,
    ));

  const close = async (action: ActionRow, note: string) => {
    const [done] = await db.update(issueRecoveryActions).set({
      status: "resolved", outcome: "restored", resolutionNote: note, resolvedAt: now, updatedAt: now,
    }).where(sameState(action)).returning({ id: issueRecoveryActions.id });
    return Boolean(done);
  };

  for (const { action, issue } of rows) {
    if (issue.status === "done" || issue.status === "cancelled") {
      if (await close(action, "source_terminal")) { result.resolved += 1; result.issueIds.push(issue.id); }
      continue;
    }
    // Owner wake before the board (AGE-9822): the recovery flow counts the wakes itself and parks the task
    // on the board when they run out; the sweep must not move it to the manager in between.
    if (asRecord(action.wakePolicy).type === "agent_wake") continue;
    if (await options.hasLiveTarget(issue, action)) {
      if (await close(action, "target_valid")) { result.covered += 1; result.issueIds.push(issue.id); }
      continue;
    }
    const armedDeadline = readDate(asRecord(action.evidence).internalDeadlineAt);
    const timeoutAt = action.timeoutAt ?? null;
    // AGE-12513: a retry scheduled later does not extend the wait: the window runs from classification
    // (createdAt). A retry that has just come due (timeoutAt = retryAt) has not had time to start: it gets
    // one window from its due time before it counts as expired. Only the persisted deadline is exact.
    const retryStillAhead = Boolean(timeoutAt && timeoutAt.getTime() > now.getTime());
    const deadline = armedDeadline ?? timeoutAt;
    const effectiveDeadline = armedDeadline ??
      (timeoutAt ? new Date((retryStillAhead ? action.createdAt : timeoutAt).getTime() + windowMs) : null);
    if (effectiveDeadline && effectiveDeadline.getTime() > now.getTime()) {
      if (!armedDeadline) {
        const armedAt = retryStillAhead ? effectiveDeadline : new Date(now.getTime() + windowMs);
        const [armed] = await db.update(issueRecoveryActions).set({
          evidence: { ...asRecord(action.evidence), internalDeadlineAt: armedAt.toISOString() },
        }).where(sameState(action)).returning({ id: issueRecoveryActions.id });
        if (armed) result.armed += 1;
      }
      result.waiting += 1;
      continue;
    }
    // Overdue (or a legacy row with no deadline at all). A run that is really
    // executing keeps its owner; queued, cancelled and finished runs are not targets.
    if ((await scheduledRunStatus(db, action)) === "running") { result.waiting += 1; continue; }
    const reason = deadline ? "deadline_expired" : "deadline_missing";
    if (await escalateDeliberateWaitAction(db, { action, issue, reason }, options)) {
      result.escalated += 1;
      result.issueIds.push(issue.id);
    }
  }
  return result;
}
