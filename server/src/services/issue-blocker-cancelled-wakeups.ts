import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issues } from "@paperclipai/db";
import {
  CANCELLED_BLOCKER_DECISION_INSTRUCTION,
  describeCancelledBlockerOutcomeWake,
} from "./issue-blocker-outcome.js";

// Blocco annullato (AGE-7104, semantics updated by AGE-8897/AGE-9022): a
// cancelled blocker closes its blocks edge like a done one, but its work was
// NOT completed. The dependent's assignee is woken once per cancellation with
// the explicit `cancelled` outcome and the «Annullato perché:» reason, to
// decide whether the dependent can proceed without that work, needs a
// replacement blocker, or must itself be cancelled or escalated.
export const ISSUE_BLOCKER_CANCELLED_WAKE_REASON = "issue_blocker_cancelled";
export const ISSUE_BLOCKER_CANCELLED_WAKE_LABEL = "blocco annullato";
export const ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION = "blocker_cancelled";
export const ISSUE_BLOCKER_CANCELLED_WAKE_INSTRUCTION =
  "The blocker was cancelled: its work was not completed. " + CANCELLED_BLOCKER_DECISION_INSTRUCTION;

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
    blockerOutcomeEvent: "cancelled" as const,
    wakeLabel: ISSUE_BLOCKER_CANCELLED_WAKE_LABEL,
    instruction: ISSUE_BLOCKER_CANCELLED_WAKE_INSTRUCTION,
    mutation: ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION,
  };
}

/**
 * Prompt block for a «blocco annullato» wake. The wake has no human comment: it
 * names the cancelled blocker, says its work was not completed, gives the
 * cancellation reason when the admission gate attached it, and states the
 * decision the agent owes (AGE-7846, AGE-9022). Rendered through the wake
 * payload's `livenessContinuation` block, which installed adapters print.
 */
export function describeIssueBlockerCancelledWake(
  contextSnapshot: Record<string, unknown> | null | undefined,
): {
  attempt: null;
  maxAttempts: null;
  sourceRunId: null;
  state: string;
  reason: string;
  instruction: string;
} | null {
  const context = contextSnapshot ?? {};
  if (context.wakeReason !== ISSUE_BLOCKER_CANCELLED_WAKE_REASON) return null;
  const blockerId = context.cancelledBlockerIssueId;
  if (typeof blockerId !== "string" || blockerId.length === 0) return null;
  const enriched = describeCancelledBlockerOutcomeWake(
    {
      ...context,
      // This wake is about one cancellation: describe that blocker even when
      // the dependent's other closed blockers are done.
      blockerOutcome: "cancelled",
      cancelledBlockerSummaries: Array.isArray(context.cancelledBlockerSummaries)
        ? (context.cancelledBlockerSummaries as Array<Record<string, unknown>>).filter(
            (row) => row && row.id === blockerId,
          )
        : [],
    },
    ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
  );
  if (enriched) {
    // Same promise as the fallback below: this wake carries no human comment.
    return {
      ...enriched,
      state: ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION,
      instruction: `${enriched.instruction} This wake has no human comment to answer.`,
    };
  }
  const summaries = Array.isArray(context.unresolvedBlockerSummaries)
    ? (context.unresolvedBlockerSummaries as Array<Record<string, unknown>>)
    : [];
  const summary = summaries.find((row) => row && row.id === blockerId);
  const identifier =
    summary && typeof summary.identifier === "string" && summary.identifier.length > 0
      ? summary.identifier
      : null;
  const blockerLabel = identifier ? `${identifier} (${blockerId})` : blockerId;
  return {
    attempt: null,
    maxAttempts: null,
    sourceRunId: null,
    state: ISSUE_BLOCKER_CANCELLED_WAKE_MUTATION,
    reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
    instruction:
      `Blocker outcome: CANCELLED — blocker ${blockerLabel} was cancelled, its work was not completed. ` +
      "This wake has no human comment to answer. " +
      CANCELLED_BLOCKER_DECISION_INSTRUCTION,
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

type BlockerCancelledWakeOptions = {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "agent" | "user" | "system";
  requestedByActorId: string | null;
  contextSnapshot: Record<string, unknown>;
};

/**
 * Post-commit side of every transition to cancelled (see the
 * `wake_cancelled_blocker_dependents` post-commit action in issues.ts): one
 * «blocco annullato» wake per blocked dependent of the cancelled blocker.
 */
export async function wakeCancelledBlockerDependents(
  db: Db,
  input: {
    companyId: string;
    blockerIssueId: string;
    requestedByActorType: "agent" | "user" | "system";
    requestedByActorId: string | null;
    /** «Annullato perché:» reason of the cancelling request, if it carried one. */
    cancellationReason?: string | null;
    listDependents: (blockerIssueId: string) => Promise<
      Array<{ id: string; assigneeAgentId: string; blockerCancelledAt?: Date | string | null }>
    >;
    wakeup: (agentId: string, opts: BlockerCancelledWakeOptions) => Promise<unknown>;
    findExisting?: typeof findExistingIssueBlockerCancelledWake;
    onWakeError?: (err: unknown, dependentIssueId: string, attempt: number) => void;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
) {
  const findExisting = input.findExisting ?? findExistingIssueBlockerCancelledWake;
  const maxAttempts = Math.max(1, input.maxAttempts ?? 3);
  const retryDelayMs = input.retryDelayMs ?? 250;
  const planned = await planIssueBlockerCancelledWakes(db, {
    companyId: input.companyId,
    cancelledBlockerIssueId: input.blockerIssueId,
    dependents: await input.listDependents(input.blockerIssueId),
    findExisting,
  });
  const delivered: typeof planned = [];
  let pending = planned;
  // Each dependent is isolated: a failed wake never prevents the others.
  // Failed ones are retried; a retry first checks the idempotency key, so a
  // wake recorded before the error is not sent twice.
  for (let attempt = 1; attempt <= maxAttempts && pending.length > 0; attempt += 1) {
    const failed: typeof planned = [];
    for (const wake of pending) {
      try {
        if (attempt > 1 && await findExisting(db, { companyId: input.companyId, idempotencyKey: wake.idempotencyKey })) {
          delivered.push(wake);
          continue;
        }
        await input.wakeup(wake.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
          payload: wake.payload,
          idempotencyKey: wake.idempotencyKey,
          requestedByActorType: input.requestedByActorType,
          requestedByActorId: input.requestedByActorId,
          contextSnapshot: {
            ...wake.payload,
            taskId: wake.dependentIssueId,
            wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
            source: "issue.blocker_cancelled",
            ...(input.cancellationReason
              ? { cancelledBlockerReason: input.cancellationReason }
              : {}),
          },
        });
        delivered.push(wake);
      } catch (err) {
        input.onWakeError?.(err, wake.dependentIssueId, attempt);
        failed.push(wake);
      }
    }
    pending = failed;
    if (pending.length > 0 && attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
  return { planned, delivered, failed: pending };
}

/**
 * Dependency gates (wake admission and queued-run claim) skip wakes while a
 * dependent still has open blockers. A «blocco annullato» wake must still
 * reach the assignee when the cancelled blocker was one of several (the others
 * still open), so it is let through in the bounded dependency-blocked
 * interaction mode, but only when its own blocker is really a `blocks`
 * blocker of the dependent and is `cancelled` in the database: a forged reason
 * or a live blocker does not pass (AGE-7846, AGE-9022).
 */
export async function allowsIssueBlockerCancelledWake(
  dbOrTx: Pick<Db, "select">,
  input: {
    companyId: string;
    contextSnapshot: Record<string, unknown> | null | undefined;
    blockerIssueIds: readonly string[];
  },
): Promise<boolean> {
  const context = input.contextSnapshot ?? {};
  if (context.wakeReason !== ISSUE_BLOCKER_CANCELLED_WAKE_REASON) return false;
  const blockerId = context.cancelledBlockerIssueId;
  if (typeof blockerId !== "string" || blockerId.length === 0) return false;
  if (!input.blockerIssueIds.includes(blockerId)) return false;
  const rows = await dbOrTx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.id, blockerId),
        eq(issues.companyId, input.companyId),
        eq(issues.status, "cancelled"),
      ),
    );
  return rows.length > 0;
}
