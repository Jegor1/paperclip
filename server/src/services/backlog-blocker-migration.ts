import { and, eq, inArray, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { issueRelations, issues, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { issueService } from "./issues.js";
import { prepareIssueMonitorUpdate } from "./issue-monitors.js";

/**
 * One-shot conversion of existing `blocks` relations whose blocker is in
 * backlog (AGE-8325 / AGE-8331). Paperclip never wakes backlog work, so those
 * chains never move. New relations of this kind are already rejected by the
 * issues service; this command repairs the ones created before the guard.
 *
 * - Default is a preview: nothing is written.
 * - Each converted relation is removed from the blocked task, which gets a
 *   timed monitor when it can hold one (agent assignee, in_progress/in_review
 *   or a `blocked` task left without unresolved blockers, moved to
 *   in_progress). An audit comment and an activity row record the reason.
 * - A `blocked` task with no agent assignee whose only unresolved blockers are
 *   backlog reminders is skipped and reported: removing the relation would
 *   leave it blocked with nothing that can ever wake it.
 * - Only identifiable reminders ("Promemoria ...") are converted. Any other
 *   backlog blocker may be a real prerequisite: it is kept and reported as
 *   `unclassified`.
 * - Human requests ("Per Jegor", user-assigned blockers) are only reported:
 *   they belong to the human-request migration (AGE-8326).
 * - Blocker tasks are never edited or cleaned up.
 * - Idempotent: a second run finds no convertible relation and writes nothing.
 */

export const BACKLOG_BLOCKER_MIGRATION_ACTION = "issue.backlog_blocker_migrated";
const CLOSED_STATUSES = ["done", "cancelled"] as const;
const MONITOR_STATUSES = new Set(["in_progress", "in_review"]);
const MIN_DELAY_MS = 2 * 60 * 1000;
const HUMAN_REQUEST_TITLE = /\b(per\s+jegor|da\s+approvare)\b/i;
// Explicit reminder convention only: "[Promemoria] ..." / "[Reminder] ..." or a
// title that starts with "Promemoria"/"Reminder" immediately followed by a date
// (YYYY-MM-DD). A title that merely mentions the word (e.g. "Implementare
// promemoria automatici") is real work and stays unclassified.
const REMINDER_TITLE = /^\s*(?:\[(?:promemoria|reminder)\]|(?:promemoria|reminder)\s*[:·\-–—]?\s*\d{4}-\d{2}-\d{2}\b)/i;

/**
 * - convert: an identifiable timed reminder ("Promemoria ...").
 * - human_request: left to the human-request migration (AGE-8326).
 * - unclassified: any other backlog blocker. It may be a real prerequisite, so
 *   it is never removed; it is only reported for a human/lead decision.
 */
export type BacklogBlockerClassification = "convert" | "human_request" | "unclassified";

export interface BacklogBlockerMigrationEntry {
  companyId: string;
  blockedIssueId: string;
  blockedIdentifier: string | null;
  blockedStatus: string;
  blockerIssueId: string;
  blockerIdentifier: string | null;
  blockerTitle: string;
  classification: BacklogBlockerClassification;
}

export interface BacklogBlockerMigrationPlanItem {
  companyId: string;
  blockedIssueId: string;
  blockedIdentifier: string | null;
  fromStatus: string;
  toStatus: string;
  removedBlockerIssueIds: string[];
  removedBlockerIdentifiers: string[];
  monitorNextCheckAt: string | null;
  reason: string;
}

export interface BacklogBlockerMigrationReport {
  applied: boolean;
  entries: BacklogBlockerMigrationEntry[];
  plan: BacklogBlockerMigrationPlanItem[];
  humanRequests: BacklogBlockerMigrationEntry[];
  /** Backlog blockers that are not identifiable reminders: never touched, only reported. */
  unclassified: BacklogBlockerMigrationEntry[];
  /** Left untouched because no wake path exists after removal; needs an owner. */
  skipped: BacklogBlockerMigrationPlanItem[];
}

export function classifyBacklogBlocker(blocker: {
  title: string;
  assigneeUserId: string | null;
}): BacklogBlockerClassification {
  if (blocker.assigneeUserId) return "human_request";
  if (HUMAN_REQUEST_TITLE.test(blocker.title)) return "human_request";
  if (REMINDER_TITLE.test(blocker.title)) return "convert";
  return "unclassified";
}

const TITLE_DATE = /(\d{4})-(\d{2})-(\d{2})(?:\D{1,80}?\b(\d{1,2})[:.](\d{2})\b)?/;

function romeOffsetMinutes(at: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Rome",
    timeZoneName: "shortOffset",
  }).formatToParts(at);
  const label = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT+1";
  const match = /GMT([+-]\d{1,2})(?::(\d{2}))?/.exec(label);
  if (!match) return 60;
  const hours = Number(match[1]);
  return hours * 60 + Math.sign(hours) * Number(match[2] ?? 0);
}

/** Reads "Promemoria 2026-12-05 · ... alle 12:45" as Europe/Rome local time. */
export function parseReminderDueAt(title: string): Date | null {
  const match = TITLE_DATE.exec(title);
  if (!match) return null;
  const [, y, m, d, hh, mm] = match;
  const hour = hh === undefined ? 9 : Number(hh);
  const minute = mm === undefined ? 0 : Number(mm);
  if (hour > 23 || minute > 59) return null;
  const naiveUtc = Date.UTC(Number(y), Number(m) - 1, Number(d), hour, minute);
  if (Number.isNaN(naiveUtc)) return null;
  const offset = romeOffsetMinutes(new Date(naiveUtc));
  return new Date(naiveUtc - offset * 60 * 1000);
}

export function resolveMonitorNextCheckAt(
  blockers: Array<{ title: string; monitorNextCheckAt: Date | null }>,
  now: Date,
) {
  const floor = now.getTime() + MIN_DELAY_MS;
  const dueTimes = blockers.map((blocker) => blocker.monitorNextCheckAt ?? parseReminderDueAt(blocker.title));
  // A reminder that is already due (or has no readable date) must not be
  // postponed by a later one: the task wakes now.
  if (dueTimes.length === 0 || dueTimes.some((value) => !(value instanceof Date) || value.getTime() <= floor)) {
    return new Date(floor);
  }
  const earliest = Math.min(...dueTimes.map((value) => (value as Date).getTime()));
  return new Date(earliest);
}

export function backlogBlockerMigrationService(db: Db) {
  const svc = issueService(db);
  const blocker = alias(issues, "backlog_blocker");
  const blocked = alias(issues, "blocked_issue");

  async function listEntries(companyId?: string | null): Promise<BacklogBlockerMigrationEntry[]> {
    const rows = await db
      .select({
        companyId: issueRelations.companyId,
        blockedIssueId: blocked.id,
        blockedIdentifier: blocked.identifier,
        blockedStatus: blocked.status,
        blockerIssueId: blocker.id,
        blockerIdentifier: blocker.identifier,
        blockerTitle: blocker.title,
        blockerAssigneeUserId: blocker.assigneeUserId,
      })
      .from(issueRelations)
      .innerJoin(blocker, eq(blocker.id, issueRelations.issueId))
      .innerJoin(blocked, eq(blocked.id, issueRelations.relatedIssueId))
      .where(
        and(
          eq(issueRelations.type, "blocks"),
          eq(blocker.status, "backlog"),
          notInArray(blocked.status, [...CLOSED_STATUSES]),
          companyId ? eq(issueRelations.companyId, companyId) : undefined,
        ),
      )
      .orderBy(blocked.id, blocker.id);
    return rows.map((row) => ({
      companyId: row.companyId,
      blockedIssueId: row.blockedIssueId,
      blockedIdentifier: row.blockedIdentifier,
      blockedStatus: row.blockedStatus,
      blockerIssueId: row.blockerIssueId,
      blockerIdentifier: row.blockerIdentifier,
      blockerTitle: row.blockerTitle,
      classification: classifyBacklogBlocker({
        title: row.blockerTitle,
        assigneeUserId: row.blockerAssigneeUserId,
      }),
    }));
  }

  async function planFor(
    dbOrTx: any,
    blockedIssue: typeof issues.$inferSelect,
    convertibleBlockerIds: string[],
    now: Date,
  ): Promise<{
    item: BacklogBlockerMigrationPlanItem;
    remaining: string[];
    blockerRows: Array<typeof issues.$inferSelect>;
    skip: boolean;
  } | null> {
    const currentRelations = await dbOrTx
      .select({ issueId: issueRelations.issueId, status: issues.status })
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.issueId))
      .where(
        and(
          eq(issueRelations.companyId, blockedIssue.companyId),
          eq(issueRelations.relatedIssueId, blockedIssue.id),
          eq(issueRelations.type, "blocks"),
        ),
      ) as Array<{ issueId: string; status: string }>;
    const stillBacklog = new Set(
      currentRelations
        .filter((row) => row.status === "backlog" && convertibleBlockerIds.includes(row.issueId))
        .map((row) => row.issueId),
    );
    if (stillBacklog.size === 0) return null;
    const removed = [...stillBacklog].sort();
    const remainingRows = currentRelations.filter((row) => !stillBacklog.has(row.issueId));
    const remaining = remainingRows.map((row) => row.issueId);
    const unresolvedRemaining = remainingRows.filter(
      (row) => !(CLOSED_STATUSES as readonly string[]).includes(row.status),
    );
    const blockerRows = await dbOrTx
      .select()
      .from(issues)
      .where(inArray(issues.id, removed)) as Array<typeof issues.$inferSelect>;
    const agentOwned = Boolean(blockedIssue.assigneeAgentId) && !blockedIssue.assigneeUserId;
    let toStatus = blockedIssue.status;
    let reason: string;
    let skip = false;
    if (!agentOwned && blockedIssue.status === "blocked" && unresolvedRemaining.length === 0) {
      skip = true;
      reason = "Blocked task has no agent assignee and no other unresolved blocker: relation kept, assign an agent (or a formal interaction) before migrating.";
    } else if (!agentOwned) {
      reason = "Blocked task has no agent assignee: blocker removed, no monitor (nobody would be woken).";
    } else if (MONITOR_STATUSES.has(blockedIssue.status)) {
      reason = "Timed wait moved to a monitor on the active task.";
    } else if (blockedIssue.status === "blocked" && unresolvedRemaining.length === 0) {
      toStatus = "in_progress";
      reason = "No other unresolved blocker: task resumes in_progress with a monitor at the reminder time.";
    } else if (blockedIssue.status === "blocked") {
      reason = "Other unresolved blockers remain: backlog blocker removed, the task stays blocked on real work.";
    } else {
      reason = `Task is ${blockedIssue.status}: backlog blocker removed, normal ${blockedIssue.status} wake rules apply.`;
    }
    const monitorEligible = agentOwned && MONITOR_STATUSES.has(toStatus);
    const nextCheckAt = monitorEligible ? resolveMonitorNextCheckAt(blockerRows, now) : null;
    const identifierById = new Map(blockerRows.map((row) => [row.id, row.identifier ?? row.id] as const));
    return {
      remaining,
      blockerRows,
      skip,
      item: {
        companyId: blockedIssue.companyId,
        blockedIssueId: blockedIssue.id,
        blockedIdentifier: blockedIssue.identifier,
        fromStatus: blockedIssue.status,
        toStatus,
        removedBlockerIssueIds: removed,
        removedBlockerIdentifiers: removed.map((id) => identifierById.get(id) ?? id),
        monitorNextCheckAt: nextCheckAt?.toISOString() ?? null,
        reason,
      },
    };
  }

  function auditBody(item: BacklogBlockerMigrationPlanItem, blockerRows: Array<typeof issues.$inferSelect>) {
    const lines = blockerRows.map(
      (row) => `- ${row.identifier ?? row.id} «${row.title}» (backlog): blocco rimosso, il task resta com'è.`,
    );
    return [
      "Migrazione blocchi verso backlog (AGE-8331): Paperclip non risveglia mai i task in backlog, quindi questo task non sarebbe ripartito.",
      ...lines,
      item.monitorNextCheckAt
        ? `Monitor programmato per ${item.monitorNextCheckAt}: l'assegnatario riceve la sveglia issue_monitor_due.`
        : "Nessun monitor: " + item.reason,
      item.fromStatus !== item.toStatus ? `Stato: ${item.fromStatus} → ${item.toStatus}.` : null,
      "Se l'attesa serve ancora: monitor sul task attivo, interazione formale, oppure porta il blocco in todo con un assegnatario e ricrealo.",
    ].filter(Boolean).join("\n");
  }

  async function run(options: { companyId?: string | null; apply?: boolean; now?: Date } = {}) {
    const now = options.now ?? new Date();
    const entries = await listEntries(options.companyId ?? null);
    const humanRequests = entries.filter((entry) => entry.classification === "human_request");
    const unclassified = entries.filter((entry) => entry.classification === "unclassified");
    const convertibleByBlocked = new Map<string, string[]>();
    for (const entry of entries) {
      if (entry.classification !== "convert") continue;
      const list = convertibleByBlocked.get(entry.blockedIssueId) ?? [];
      list.push(entry.blockerIssueId);
      convertibleByBlocked.set(entry.blockedIssueId, list);
    }

    const plan: BacklogBlockerMigrationPlanItem[] = [];
    const skipped: BacklogBlockerMigrationPlanItem[] = [];
    for (const [blockedIssueId, blockerIds] of convertibleByBlocked) {
      if (!options.apply) {
        const blockedIssue = await db.select().from(issues).where(eq(issues.id, blockedIssueId)).then((rows) => rows[0]);
        if (!blockedIssue) continue;
        const planned = await planFor(db, blockedIssue, blockerIds, now);
        if (planned) (planned.skip ? skipped : plan).push(planned.item);
        continue;
      }
      const outcome = await db.transaction(async (tx) => {
        const blockedIssue = await tx
          .select()
          .from(issues)
          .where(eq(issues.id, blockedIssueId))
          .for("update")
          .then((rows) => rows[0]);
        if (!blockedIssue || (CLOSED_STATUSES as readonly string[]).includes(blockedIssue.status)) return null;
        const planned = await planFor(tx, blockedIssue, blockerIds, now);
        if (!planned) return null;
        const { item: planItem, remaining, blockerRows } = planned;
        if (planned.skip) return { item: planItem, skipped: true };
        let patch: Record<string, unknown> = { blockedByIssueIds: remaining };
        if (planItem.toStatus !== blockedIssue.status) patch.status = planItem.toStatus;
        if (planItem.monitorNextCheckAt) {
          const notes = `Promemoria migrato da ${planItem.removedBlockerIdentifiers.join(", ")} (AGE-8331)`.slice(0, 500);
          patch = {
            ...patch,
            ...prepareIssueMonitorUpdate(
              { ...blockedIssue, status: planItem.toStatus } as typeof issues.$inferSelect,
              { nextCheckAt: planItem.monitorNextCheckAt, notes } as any,
              { type: "none" },
              now,
            ),
          };
        }
        await svc.update(blockedIssue.id, patch as any, tx);
        await svc.addComment(blockedIssue.id, auditBody(planItem, blockerRows), {}, { authorType: "system" }, tx);
        await logActivity(tx as unknown as Db, {
          companyId: blockedIssue.companyId,
          actorType: "system",
          actorId: "backlog_blocker_migration",
          action: BACKLOG_BLOCKER_MIGRATION_ACTION,
          entityType: "issue",
          entityId: blockedIssue.id,
          issueId: blockedIssue.id,
          details: {
            source: "AGE-8331",
            reason: planItem.reason,
            fromStatus: planItem.fromStatus,
            toStatus: planItem.toStatus,
            removedBlockerIssueIds: planItem.removedBlockerIssueIds,
            removedBlockerIdentifiers: planItem.removedBlockerIdentifiers,
            monitorNextCheckAt: planItem.monitorNextCheckAt,
          },
        });
        return { item: planItem, skipped: false };
      });
      if (outcome) (outcome.skipped ? skipped : plan).push(outcome.item);
    }

    return {
      applied: Boolean(options.apply),
      entries,
      plan,
      humanRequests,
      unclassified,
      skipped,
    } satisfies BacklogBlockerMigrationReport;
  }

  return {
    listEntries,
    preview: (options: { companyId?: string | null; now?: Date } = {}) => run({ ...options, apply: false }),
    apply: (options: { companyId?: string | null; now?: Date } = {}) => run({ ...options, apply: true }),
  };
}
