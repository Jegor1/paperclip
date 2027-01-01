import { and, asc, eq, exists, isNull, inArray, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, agents, issueRelations, issues } from "@paperclipai/db";
import { visibleIssueCondition } from "../issue-visibility.js";
import { logger } from "../../middleware/logger.js";
import { runsWithoutProgress } from "../agent-issue-progress.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { countTransitiveDependents, escalatedPriorityForImpact, type BlockEdge } from "./stalled-blocker-impact.js";

/**
 * AGE-11246 (mechanism 1). A blocked chain ends on a terminal issue: when that
 * terminal is `todo` or `in_progress`, assigned to an agent and has no run
 * (`execution_run_id` null), nothing advances it and the whole chain stays
 * still. A periodic pass wakes the terminal's assignee once per time bucket
 * (idempotent), so an agent that lost its run is always called back.
 * AGE-13317: not again if that agent already ran on the terminal in the last
 * 24 hours and nobody else moved it since.
 * Backlog terminals are deliberate parking (see backlog-blocker-alarm) and are
 * not woken here.
 */
export const TERMINAL_BLOCKER_WAKE_BUCKET_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_BLOCKER_WAKE_REASON = "issue_terminal_blocker_no_run";
const TERMINAL_BLOCKER_WAKE_ACTOR_ID = "issue_terminal_blocker_wake";
const TERMINAL_BLOCKER_WAKE_CANDIDATE_LIMIT = 1000;
const TERMINAL_BLOCKER_WAKE_PASS_LIMIT = 200;
const INVOKABLE_AGENT_STATUSES = ["idle", "active", "running", "error"];

type ImpactCandidate = Pick<typeof issues.$inferSelect, "companyId" | "status" | "priority"> & {
  issueId: string;
  agentId: string;
};

/** Promote only the priority observed by this sweep; an operator may have changed it since. */
export async function promoteTerminalBlockerPriority(
  db: Db,
  candidate: ImpactCandidate,
  dependents: number,
  now: Date,
) {
  const raised = escalatedPriorityForImpact(candidate.priority, dependents);
  if (!raised) return false;
  const publications: ActivityPublication[] = [];
  const changed = await db.transaction(async (tx) => {
    const [updated] = await tx.update(issues).set({ priority: raised, updatedAt: now }).where(and(
      eq(issues.id, candidate.issueId),
      eq(issues.companyId, candidate.companyId),
      eq(issues.status, candidate.status),
      eq(issues.priority, candidate.priority),
      eq(issues.assigneeAgentId, candidate.agentId),
      isNull(issues.executionRunId),
    )).returning({ id: issues.id });
    if (!updated) return false;
    await logActivity(tx, {
      companyId: candidate.companyId,
      actorType: "system",
      actorId: TERMINAL_BLOCKER_WAKE_ACTOR_ID,
      agentId: candidate.agentId,
      action: "issue.priority_raised_by_chain_impact",
      entityType: "issue",
      entityId: candidate.issueId,
      details: { from: candidate.priority, to: raised, dependents },
    }, publications);
    return true;
  });
  for (const publication of publications) publishActivity(publication);
  return changed;
}

type TerminalBlockerWakeup = (
  agentId: string,
  opts: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
  },
) => Promise<{ id: string } | null>;

export function buildTerminalBlockerWakeKey(issueId: string, now: Date) {
  return `issue-terminal-blocker-wake:${issueId}:${Math.floor(now.getTime() / TERMINAL_BLOCKER_WAKE_BUCKET_MS)}`;
}

export async function reconcileTerminalBlockerWakes(
  db: Db,
  deps: { enqueueWakeup: TerminalBlockerWakeup },
  opts?: { now?: Date; companyId?: string | null },
) {
  const now = opts?.now ?? new Date();
  const result = { checked: 0, woken: 0, pauseHoldSkipped: 0, wakeDeferred: 0, alreadyWoken: 0, noProgressSkipped: 0, failed: 0, issueIds: [] as string[] };
  const dependent = alias(issues, "terminal_blocker_dependent");

  const filters = [
    inArray(issues.status, ["todo", "in_progress"]),
    isNull(issues.executionRunId),
    visibleIssueCondition(),
    inArray(agents.status, INVOKABLE_AGENT_STATUSES),
    // The terminal blocks at least one blocked issue of the same company.
    exists(
      db
        .select({ id: issueRelations.id })
        .from(issueRelations)
        .innerJoin(dependent, and(eq(dependent.id, issueRelations.relatedIssueId), eq(dependent.companyId, issueRelations.companyId)))
        .where(and(
          eq(issueRelations.type, "blocks"),
          eq(issueRelations.issueId, issues.id),
          eq(issueRelations.companyId, issues.companyId),
          eq(dependent.status, "blocked"),
        )),
    ),
  ];
  if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));

  const candidates = await db
    .select({ companyId: issues.companyId, issueId: issues.id, agentId: agents.id, status: issues.status, priority: issues.priority,
      statusVersion: issues.statusVersion })
    .from(issues)
    .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, issues.companyId)))
    .where(and(...filters))
    .orderBy(asc(issues.updatedAt), asc(issues.id))
    .limit(TERMINAL_BLOCKER_WAKE_CANDIDATE_LIMIT);
  result.checked = candidates.length;

  // AGE-8473: open "blocks" edges per company, to count who depends on each leaf.
  const edgesByCompany = new Map<string, BlockEdge[]>();
  for (const companyId of new Set(candidates.map((c) => c.companyId))) {
    const rows = await db
      .select({ blockerId: issueRelations.issueId, dependentId: issueRelations.relatedIssueId })
      .from(issueRelations)
      .innerJoin(dependent, and(eq(dependent.id, issueRelations.relatedIssueId), eq(dependent.companyId, issueRelations.companyId)))
      .where(and(
        eq(issueRelations.type, "blocks"),
        eq(issueRelations.companyId, companyId),
        notInArray(dependent.status, ["done", "cancelled"]),
      ));
    edgesByCompany.set(companyId, rows);
  }

  for (const candidate of candidates) {
    try {
      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.issueId)) {
        result.pauseHoldSkipped += 1;
        continue;
      }
      const dependents = countTransitiveDependents(edgesByCompany.get(candidate.companyId) ?? [], candidate.issueId);
      await promoteTerminalBlockerPriority(db, candidate, dependents, now);
      if (result.woken >= TERMINAL_BLOCKER_WAKE_PASS_LIMIT) continue;
      // The queue does not dedupe on idempotencyKey: without this check the
      // sweep re-wakes the assignee on every pass while the issue sits between
      // runs (execution_run_id null). One queued wake per issue per bucket.
      const wakeKey = buildTerminalBlockerWakeKey(candidate.issueId, now);
      const [alreadyWoken] = await db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, candidate.companyId),
          eq(agentWakeupRequests.agentId, candidate.agentId),
          eq(agentWakeupRequests.idempotencyKey, wakeKey),
          notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
        ))
        .limit(1);
      if (alreadyWoken) {
        result.alreadyWoken += 1;
        continue;
      }
      // AGE-13317: a run already happened and nothing moved since: another one finds the same.
      if ((await runsWithoutProgress(db, candidate, new Date(now.getTime() - TERMINAL_BLOCKER_WAKE_BUCKET_MS), () => 1)).reached) {
        result.noProgressSkipped += 1;
        continue;
      }
      const wake = await deps.enqueueWakeup(candidate.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: TERMINAL_BLOCKER_WAKE_REASON,
        payload: { issueId: candidate.issueId, status: candidate.status, dependents },
        idempotencyKey: wakeKey,
        requestedByActorType: "system",
        requestedByActorId: TERMINAL_BLOCKER_WAKE_ACTOR_ID,
        contextSnapshot: {
          issueId: candidate.issueId,
          taskId: candidate.issueId,
          wakeReason: TERMINAL_BLOCKER_WAKE_REASON,
          source: "issue_terminal_blocker_wake",
        },
      });
      if (!wake) {
        result.wakeDeferred += 1;
        continue;
      }
      result.woken += 1;
      result.issueIds.push(candidate.issueId);
    } catch (err) {
      result.failed += 1;
      logger.error({ err, issueId: candidate.issueId }, "terminal blocker wake failed");
    }
  }
  return result;
}
