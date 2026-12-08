import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, issues } from "@paperclipai/db";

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

/**
 * Prompt block for a «blocco annullato» wake admitted in dependency-blocked
 * interaction mode. The generic mode only says "respond or triage the human
 * comment", but this wake has no comment: it names the cancelled blocker and
 * the decision the agent owes on the relation (AGE-7846). Rendered through the
 * wake payload's `livenessContinuation` block, which installed adapters print.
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
  if (context.dependencyBlockedInteraction !== true) return null;
  const blockerId = context.cancelledBlockerIssueId;
  if (typeof blockerId !== "string" || blockerId.length === 0) return null;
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
      `blocker ${blockerLabel} was cancelled while this issue is still blocked by it. ` +
      "This wake has no human comment to answer: the execution scope is the blocked-by relation. " +
      ISSUE_BLOCKER_CANCELLED_WAKE_INSTRUCTION +
      " Then either remove the cancelled blocker from blockedByIssueIds (and resume the work if no other blocker remains) " +
      "or set a live replacement blocker, and leave a comment saying which and why.",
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
 * «blocco annullato» wake per blocked dependent still holding the relation.
 */
export async function wakeCancelledBlockerDependents(
  db: Db,
  input: {
    companyId: string;
    blockerIssueId: string;
    requestedByActorType: "agent" | "user" | "system";
    requestedByActorId: string | null;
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
 * A «blocco annullato» wake is sent precisely while the cancelled blocker still
 * holds the relation, so the dependency gates (wake admission and queued-run
 * claim) would always skip or cancel it as `issue_dependencies_blocked`
 * (AGE-7846). It is let through, in the bounded dependency-blocked interaction
 * mode, only when its own blocker is one of the unresolved blockers and is
 * really `cancelled` in the database: a forged reason on a live blocker does
 * not pass.
 */
export async function allowsIssueBlockerCancelledWake(
  dbOrTx: Pick<Db, "select">,
  input: {
    companyId: string;
    contextSnapshot: Record<string, unknown> | null | undefined;
    unresolvedBlockerIssueIds: readonly string[];
  },
): Promise<boolean> {
  const context = input.contextSnapshot ?? {};
  if (context.wakeReason !== ISSUE_BLOCKER_CANCELLED_WAKE_REASON) return false;
  const blockerId = context.cancelledBlockerIssueId;
  if (typeof blockerId !== "string" || blockerId.length === 0) return false;
  if (!input.unresolvedBlockerIssueIds.includes(blockerId)) return false;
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
