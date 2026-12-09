import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments, issues } from "@paperclipai/db";

// Esito dei blocchi (AGE-8897, AGE-9022). A `cancelled` blocker closes its
// blocks edge exactly like a `done` one, but the work it stood for was NOT
// completed. Every wake that reaches a dependent after its blockers closed
// carries the outcome explicitly, so the assignee never reads a cancellation as
// finished upstream work.

/**
 * One rule for every gate that asks "does this blocker still hold its
 * dependent?" (readiness, plugin wake requests, Slack settlement): `done` and
 * `cancelled` close the edge (AGE-8897). Workspace finalization of done
 * blockers is checked separately by readiness.
 */
export function isClosedBlockerStatus(status: string | null | undefined): boolean {
  return status === "done" || status === "cancelled";
}

export type IssueBlockerOutcome = "done" | "cancelled" | "mixed";

export type CancelledBlockerSummary = {
  id: string;
  identifier: string | null;
  title: string;
  cancelledAt: string | null;
  /** Text after «Annullato perché:» in the latest cancellation comment, if any. */
  cancellationReason: string | null;
};

const CANCELLATION_REASON_RE = /Annullato\s+perch[éèe]\s*:\s*([\s\S]*)/i;
const CANCELLATION_REASON_MAX_CHARS = 500;
const CANCELLATION_REASON_COMMENT_LOOKBACK = 20;

export function extractCancellationReason(body: string | null | undefined): string | null {
  const match = CANCELLATION_REASON_RE.exec(body ?? "");
  if (!match) return null;
  const reason = match[1]!.trim().replace(/\s+/g, " ");
  if (reason.length === 0) return null;
  return reason.length > CANCELLATION_REASON_MAX_CHARS
    ? `${reason.slice(0, CANCELLATION_REASON_MAX_CHARS)}…`
    : reason;
}

/**
 * Outcome of the blockers that are already closed: `done` when every closed
 * blocker finished, `cancelled` when every closed one was cancelled, `mixed`
 * when both. Still-open blockers are ignored (they have no outcome yet).
 */
export function classifyIssueBlockerOutcome(input: {
  blockerIssueIds: readonly string[];
  cancelledBlockerIssueIds: readonly string[];
  unresolvedBlockerIssueIds?: readonly string[];
}): IssueBlockerOutcome {
  const cancelled = new Set(input.cancelledBlockerIssueIds);
  if (cancelled.size === 0) return "done";
  const open = new Set(input.unresolvedBlockerIssueIds ?? []);
  const closedNotCancelled = [...new Set(input.blockerIssueIds)].filter(
    (id) => !cancelled.has(id) && !open.has(id),
  );
  return closedNotCancelled.length === 0 ? "cancelled" : "mixed";
}

export async function listCancelledBlockerSummaries(
  dbOrTx: Pick<Db, "select">,
  companyId: string,
  cancelledBlockerIssueIds: readonly string[],
): Promise<CancelledBlockerSummary[]> {
  const ids = [...new Set(cancelledBlockerIssueIds.filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await dbOrTx
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      cancelledAt: issues.cancelledAt,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.id, ids),
        eq(issues.status, "cancelled"),
      ),
    );
  const summaries: CancelledBlockerSummary[] = [];
  for (const row of rows) {
    const comments = await dbOrTx
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          eq(issueComments.issueId, row.id),
          isNull(issueComments.deletedAt),
        ),
      )
      .orderBy(desc(issueComments.createdAt))
      .limit(CANCELLATION_REASON_COMMENT_LOOKBACK);
    let cancellationReason: string | null = null;
    for (const comment of comments) {
      cancellationReason = extractCancellationReason(comment.body);
      if (cancellationReason) break;
    }
    summaries.push({
      id: row.id,
      identifier: row.identifier ?? null,
      title: row.title,
      cancelledAt: row.cancelledAt ? new Date(row.cancelledAt).toISOString() : null,
      cancellationReason,
    });
  }
  return summaries.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

/** Fields merged into the wake context snapshot (and therefore the run prompt). */
export function buildIssueBlockerOutcomeContext(input: {
  blockerIssueIds: readonly string[];
  unresolvedBlockerIssueIds?: readonly string[];
  cancelledBlockerSummaries: readonly CancelledBlockerSummary[];
}) {
  const cancelledBlockerIssueIds = input.cancelledBlockerSummaries.map((row) => row.id);
  return {
    blockerOutcome: classifyIssueBlockerOutcome({
      blockerIssueIds: input.blockerIssueIds,
      cancelledBlockerIssueIds,
      unresolvedBlockerIssueIds: input.unresolvedBlockerIssueIds,
    }),
    cancelledBlockerIssueIds,
    cancelledBlockerSummaries: input.cancelledBlockerSummaries.map((row) => ({ ...row })),
  };
}

function blockerLabel(summary: Record<string, unknown>): string {
  const id = typeof summary.id === "string" ? summary.id : "unknown";
  const identifier =
    typeof summary.identifier === "string" && summary.identifier.length > 0 ? summary.identifier : null;
  return identifier ? `${identifier} (${id})` : id;
}

export function describeCancelledBlockers(summaries: ReadonlyArray<Record<string, unknown>>): string {
  return summaries
    .map((summary) => {
      const reason =
        typeof summary.cancellationReason === "string" && summary.cancellationReason.length > 0
          ? `reason: «${summary.cancellationReason}»`
          : "no «Annullato perché:» reason recorded";
      return `${blockerLabel(summary)} was CANCELLED, its work was not completed (${reason})`;
    })
    .join("; ");
}

export const CANCELLED_BLOCKER_DECISION_INSTRUCTION =
  "The cancelled blocker no longer holds the blocked-by relation, but do not treat its work as done. " +
  "Decide explicitly: proceed only if this issue no longer needs that work; otherwise set a live replacement " +
  "blocker in blockedByIssueIds, or cancel or escalate this issue. Leave a comment saying which and why.";

/**
 * Prompt block (`livenessContinuation`, printed by installed adapters) for a
 * dependent woken after a blocker was cancelled: either the immediate
 * `issue_blocker_cancelled` wake or an `issue_blockers_resolved` wake whose
 * closed blocker set contains a cancellation.
 */
export function describeCancelledBlockerOutcomeWake(
  contextSnapshot: Record<string, unknown> | null | undefined,
  wakeReason: string,
): {
  attempt: null;
  maxAttempts: null;
  sourceRunId: null;
  state: string;
  reason: string;
  instruction: string;
} | null {
  const context = contextSnapshot ?? {};
  const summaries = Array.isArray(context.cancelledBlockerSummaries)
    ? (context.cancelledBlockerSummaries as Array<Record<string, unknown>>).filter(
        (row) => row && typeof row.id === "string",
      )
    : [];
  if (summaries.length === 0) return null;
  const outcome = typeof context.blockerOutcome === "string" ? context.blockerOutcome : "cancelled";
  const stillOpen = context.dependencyBlockedInteraction === true;
  const lead =
    outcome === "mixed"
      ? "Blocker outcome: MIXED — some blockers are done, but at least one was cancelled. "
      : "Blocker outcome: CANCELLED — the closed blocker below was cancelled, not completed. ";
  return {
    attempt: null,
    maxAttempts: null,
    sourceRunId: null,
    state: "blocker_cancelled",
    reason: wakeReason,
    instruction:
      lead +
      describeCancelledBlockers(summaries) +
      ". " +
      (stillOpen
        ? "Other blockers are still open, so this issue stays blocked on them; this wake has no human comment to answer. "
        : "") +
      CANCELLED_BLOCKER_DECISION_INSTRUCTION,
  };
}
