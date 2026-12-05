import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests } from "@paperclipai/db";

// Blocco annullato (AGE-7104): a cancelled blocker never resolves its dependents
// (only `done` fires issue_blockers_resolved), so the dependent's assignee is
// woken once to decide whether to remove the relation or replace the blocker.
// The relation itself is left untouched.
export const ISSUE_BLOCKER_CANCELLED_WAKE_REASON = "issue_blocker_cancelled";
export const ISSUE_BLOCKER_CANCELLED_WAKE_LABEL = "blocco annullato";
export const ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION = "blocker_cancelled";
export const ISSUE_BLOCKER_CANCELLED_WAKE_INSTRUCTION =
  "The blocker was cancelled and the blocked-by relation is still in place: decide whether to remove the relation or replace the blocker.";

// One wake per cancellation: a wake in any of these statuses (including a
// completed one) already covers the same blocker cancellation.
const COVERING_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
  "completed",
] as const;

function formatCancellation(cancelledAt: Date | string | null | undefined): string {
  if (cancelledAt == null || cancelledAt === "") return "none";
  const parsed = cancelledAt instanceof Date ? cancelledAt : new Date(cancelledAt);
  if (Number.isNaN(parsed.getTime())) return "none";
  return parsed.toISOString();
}

/**
 * `issue_blocker_cancelled:{dependent}:{blocker}:{blocker cancelledAt}`. A blocker
 * that is reopened and cancelled again gets a new `cancelledAt`, hence a new wake.
 */
export function buildIssueBlockerCancelledWakeIdempotencyKey(input: {
  dependentIssueId: string;
  cancelledBlockerIssueId: string;
  blockerCancelledAt?: Date | string | null;
}) {
  return [
    ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
    input.dependentIssueId,
    input.cancelledBlockerIssueId,
    formatCancellation(input.blockerCancelledAt),
  ].join(":");
}

export function buildIssueBlockerCancelledWakePayload(input: {
  dependentIssueId: string;
  cancelledBlockerIssueId: string;
}) {
  return {
    issueId: input.dependentIssueId,
    dependentIssueId: input.dependentIssueId,
    cancelledBlockerIssueId: input.cancelledBlockerIssueId,
    wakeLabel: ISSUE_BLOCKER_CANCELLED_WAKE_LABEL,
    instruction: ISSUE_BLOCKER_CANCELLED_WAKE_INSTRUCTION,
    mutation: ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION,
  };
}

export async function findExistingIssueBlockerCancelledWake(
  db: Db,
  input: { companyId: string; idempotencyKey: string },
) {
  const rows = await db
    .select({ id: agentWakeupRequests.id, status: agentWakeupRequests.status })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
        inArray(agentWakeupRequests.status, [...COVERING_WAKE_STATUSES]),
      ),
    );
  return rows[0] ?? null;
}

/**
 * One wake per blocked dependent of a cancelled blocker, skipping dependents
 * already covered by a wake for the same cancellation.
 */
export async function planIssueBlockerCancelledWakes(
  db: Db,
  input: {
    companyId: string;
    cancelledBlockerIssueId: string;
    dependents: Array<{
      id: string;
      assigneeAgentId: string;
      blockerCancelledAt?: Date | string | null;
    }>;
    onLookupError?: (err: unknown, dependentIssueId: string) => void;
    findExisting?: typeof findExistingIssueBlockerCancelledWake;
  },
) {
  const findExisting = input.findExisting ?? findExistingIssueBlockerCancelledWake;
  const planned: Array<{
    agentId: string;
    dependentIssueId: string;
    idempotencyKey: string;
    payload: ReturnType<typeof buildIssueBlockerCancelledWakePayload>;
  }> = [];
  const seen = new Set<string>();
  for (const dependent of input.dependents) {
    if (seen.has(dependent.id)) continue;
    seen.add(dependent.id);
    const idempotencyKey = buildIssueBlockerCancelledWakeIdempotencyKey({
      dependentIssueId: dependent.id,
      cancelledBlockerIssueId: input.cancelledBlockerIssueId,
      blockerCancelledAt: dependent.blockerCancelledAt,
    });
    try {
      const existing = await findExisting(db, {
        companyId: input.companyId,
        idempotencyKey,
      });
      if (existing) continue;
    } catch (err) {
      input.onLookupError?.(err, dependent.id);
    }
    planned.push({
      agentId: dependent.assigneeAgentId,
      dependentIssueId: dependent.id,
      idempotencyKey,
      payload: buildIssueBlockerCancelledWakePayload({
        dependentIssueId: dependent.id,
        cancelledBlockerIssueId: input.cancelledBlockerIssueId,
      }),
    });
  }
  return planned;
}
