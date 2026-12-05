import { and, asc, eq, isNotNull, lte, notExists, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agentWakeupRequests, agents, issueRelations, issues } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { issueService } from "../issues.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { logger } from "../../middleware/logger.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";

/**
 * AGE-7105 (AGE-7079, correction 2). A blocker parked in backlog never reaches
 * `done`, so its blocked dependents are never woken. A periodic pass warns the
 * agent assigned to each blocked dependent once per backlog episode, so that
 * agent removes the relation, replaces the blocker, or asks the blocker owner
 * to reactivate it. The blocker itself is never changed.
 */
export const BACKLOG_BLOCKER_ALARM_THRESHOLD_MS = 3 * 60 * 60 * 1000;
export const BACKLOG_BLOCKER_ALARM_WAKE_REASON = "issue_blocker_backlog_stale";
const BACKLOG_BLOCKER_ALARM_NOT_QUEUED_STATUSES = ["skipped", "failed", "cancelled"];
export const BACKLOG_BLOCKER_ALARM_ACTIVITY_ACTION = "issue.blocker_backlog_alarm_emitted";
export const BACKLOG_BLOCKER_ALARM_WAKE_QUEUED_ACTION = "issue.blocker_backlog_alarm_wake_queued";
const BACKLOG_BLOCKER_ALARM_ACTOR_ID = "issue_blocker_backlog_alarm";
const BACKLOG_BLOCKER_ALARM_CANDIDATE_LIMIT = 200;

type BacklogBlockerAlarmWakeup = (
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

export function buildBacklogBlockerAlarmEpisodeKey(input: {
  dependentIssueId: string;
  blockerIssueId: string;
  backlogEnteredAt: Date;
}) {
  return `issue-blocker-backlog-stale:${input.dependentIssueId}:${input.blockerIssueId}:${input.backlogEnteredAt.toISOString()}`;
}

function buildAlarmComment(input: {
  blockerLabel: string;
  blockerTitle: string;
  backlogHours: number;
  backlogEnteredAt: Date;
}) {
  return [
    `Il blocco ${input.blockerLabel} («${input.blockerTitle}») è in backlog da ${input.backlogHours} ore (dal ${input.backlogEnteredAt.toISOString()}) e questo task resta bloccato finché non si decide.`,
    "",
    "Decisione attesa, una delle tre:",
    "- rimuovi la relazione di blocco, se questo task può andare avanti senza;",
    "- sostituisci il blocco con un task attivo che faccia lo stesso lavoro;",
    "- chiedi al responsabile del blocco di riattivarlo (portarlo fuori dal backlog).",
  ].join("\n");
}

export async function reconcileBacklogBlockerAlarms(
  db: Db,
  deps: {
    enqueueWakeup: BacklogBlockerAlarmWakeup;
  },
  opts?: { now?: Date; companyId?: string | null; runId?: string | null },
) {
  const now = opts?.now ?? new Date();
  const result = {
    checked: 0,
    alarmed: 0,
    alreadyAlarmed: 0,
    pauseHoldSkipped: 0,
    wakeDeferred: 0,
    failed: 0,
    issueIds: [] as string[],
  };
  const blocker = alias(issues, "backlog_blocker");
  const cutoff = new Date(now.getTime() - BACKLOG_BLOCKER_ALARM_THRESHOLD_MS);

  const filters = [
    eq(issueRelations.type, "blocks"),
    eq(blocker.status, "backlog"),
    isNotNull(blocker.backlogEnteredAt),
    lte(blocker.backlogEnteredAt, cutoff),
    eq(issues.status, "blocked"),
    isNotNull(issues.assigneeAgentId),
    visibleIssueCondition(),
    // An episode whose wake is already queued leaves the candidate set, so it
    // never holds a slot of the per-pass limit (backlog_entered_at is stored
    // truncated to milliseconds, like the ISO string in the activity details).
    notExists(
      db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, issues.companyId),
          eq(activityLog.action, BACKLOG_BLOCKER_ALARM_WAKE_QUEUED_ACTION),
          eq(activityLog.entityId, sql`${issues.id}::text`),
          sql`${activityLog.details} ->> 'blockerIssueId' = ${blocker.id}::text`,
          sql`(${activityLog.details} ->> 'backlogEnteredAt')::timestamptz = ${blocker.backlogEnteredAt}`,
        )),
    ),
  ];
  if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));

  // Relation, blocker, dependent and assignee agent must all share one company.
  const candidates = await db
    .select({
      companyId: issues.companyId,
      dependentIssueId: issues.id,
      agentId: issues.assigneeAgentId,
      blockerIssueId: blocker.id,
      blockerIdentifier: blocker.identifier,
      blockerTitle: blocker.title,
      backlogEnteredAt: blocker.backlogEnteredAt,
    })
    .from(issueRelations)
    .innerJoin(blocker, and(eq(blocker.id, issueRelations.issueId), eq(blocker.companyId, issueRelations.companyId)))
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, issues.companyId)))
    .where(and(...filters))
    .orderBy(asc(blocker.backlogEnteredAt), asc(issues.id))
    .limit(BACKLOG_BLOCKER_ALARM_CANDIDATE_LIMIT);
  result.checked = candidates.length;

  const issuesSvc = issueService(db);
  for (const candidate of candidates) {
    const agentId = candidate.agentId;
    const backlogEnteredAt = candidate.backlogEnteredAt;
    if (!agentId || !backlogEnteredAt) continue;
    const episodeKey = buildBacklogBlockerAlarmEpisodeKey({
      dependentIssueId: candidate.dependentIssueId,
      blockerIssueId: candidate.blockerIssueId,
      backlogEnteredAt,
    });

    const [loggedAlarm] = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, candidate.companyId),
        eq(activityLog.action, BACKLOG_BLOCKER_ALARM_ACTIVITY_ACTION),
        eq(activityLog.entityId, candidate.dependentIssueId),
        sql`${activityLog.details} ->> 'episodeKey' = ${episodeKey}`,
      ))
      .limit(1);
    const [existingWake] = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, candidate.companyId),
        eq(agentWakeupRequests.idempotencyKey, episodeKey),
        // The queue stores a refused wake (wakeOnDemand off, budget hold) as a
        // skipped row with the same key: only a wake actually queued closes
        // the episode.
        notInArray(agentWakeupRequests.status, BACKLOG_BLOCKER_ALARM_NOT_QUEUED_STATUSES),
      ))
      .limit(1);

    const backlogHours = Math.floor((now.getTime() - backlogEnteredAt.getTime()) / (60 * 60 * 1000));
    const markWakeQueued = (payload: Record<string, unknown>, wakeupRequestId: string) =>
      logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: BACKLOG_BLOCKER_ALARM_ACTOR_ID,
        agentId,
        runId: opts?.runId ?? null,
        action: BACKLOG_BLOCKER_ALARM_WAKE_QUEUED_ACTION,
        entityType: "issue",
        entityId: candidate.dependentIssueId,
        details: { ...payload, episodeKey, wakeupRequestId },
      });

    try {
      if (existingWake) {
        // Wake already queued, only the marker is missing: record it so the
        // episode leaves the candidate set.
        await markWakeQueued(
          {
            issueId: candidate.dependentIssueId,
            blockerIssueId: candidate.blockerIssueId,
            backlogEnteredAt: backlogEnteredAt.toISOString(),
          },
          existingWake.id,
        );
        result.alreadyAlarmed += 1;
        continue;
      }

      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.dependentIssueId)) {
        result.pauseHoldSkipped += 1;
        continue;
      }

      let payload: Record<string, unknown>;
      const loggedDetails = loggedAlarm?.details as Record<string, unknown> | null | undefined;
      if (loggedDetails && typeof loggedDetails.commentId === "string") {
        // The comment of this episode exists but its wake was not queued:
        // retry the wake only.
        payload = { ...loggedDetails, backlogHours };
        delete payload.episodeKey;
      } else {
        const blockerLabel = candidate.blockerIdentifier ?? candidate.blockerIssueId;
        const comment = await issuesSvc.addComment(
          candidate.dependentIssueId,
          buildAlarmComment({
            blockerLabel,
            blockerTitle: candidate.blockerTitle,
            backlogHours,
            backlogEnteredAt,
          }),
          {},
          { authorType: "system" },
        );
        payload = {
          issueId: candidate.dependentIssueId,
          commentId: comment.id,
          blockerIssueId: candidate.blockerIssueId,
          blockerIdentifier: candidate.blockerIdentifier,
          backlogEnteredAt: backlogEnteredAt.toISOString(),
          backlogHours,
        };
        // The comment is recorded before the wake: a deferred or failed wake is
        // retried on the next pass without a second comment.
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: BACKLOG_BLOCKER_ALARM_ACTOR_ID,
          agentId,
          runId: opts?.runId ?? null,
          action: BACKLOG_BLOCKER_ALARM_ACTIVITY_ACTION,
          entityType: "issue",
          entityId: candidate.dependentIssueId,
          details: { ...payload, episodeKey },
        });
      }

      const wake = await deps.enqueueWakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: BACKLOG_BLOCKER_ALARM_WAKE_REASON,
        payload,
        idempotencyKey: episodeKey,
        requestedByActorType: "system",
        requestedByActorId: BACKLOG_BLOCKER_ALARM_ACTOR_ID,
        contextSnapshot: {
          issueId: candidate.dependentIssueId,
          taskId: candidate.dependentIssueId,
          wakeReason: BACKLOG_BLOCKER_ALARM_WAKE_REASON,
          source: "issue_blocker_backlog_alarm",
          blockerIssueId: candidate.blockerIssueId,
        },
      });
      if (!wake) {
        result.wakeDeferred += 1;
        continue;
      }
      await markWakeQueued(payload, wake.id);
      result.alarmed += 1;
      result.issueIds.push(candidate.dependentIssueId);
    } catch (err) {
      result.failed += 1;
      logger.error(
        { err, dependentIssueId: candidate.dependentIssueId, blockerIssueId: candidate.blockerIssueId },
        "backlog blocker alarm failed",
      );
    }
  }

  return result;
}
