// A `deferred_issue_execution` wake waits for the run holding the issue lock
// to finish and promote it. Once that holder is gone (restart, race,
// reassignment) nothing promotes the wake, so counting it as a live execution
// path hides a stranded issue from recovery, graph liveness and watchdogs
// indefinitely (AGE-6889 stayed stuck for 8 hours behind an orphaned wake).
export const DEFERRED_WAKE_FRESH_MS = 10 * 60_000;
export const DEFERRED_WAKE_HOLDER_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;

export interface DeferredWakeLivenessWake {
  companyId: string;
  issueId: string | null;
  agentId?: string | null;
  createdAt?: Date | string | null;
}

export interface DeferredWakeLivenessIssue {
  id: string;
  companyId: string;
  assigneeAgentId?: string | null;
}

export interface DeferredWakeLivenessHolderRun {
  companyId: string;
  issueId: string | null;
  agentId?: string | null;
  status: string;
}

function toMs(value: Date | string | null | undefined) {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A deferred wake is a live execution path only while a valid holder run
 * (queued, running or scheduled_retry on the same company and issue) can still
 * promote it, or while it is younger than DEFERRED_WAKE_FRESH_MS.
 *
 * When the issue has an agent assignee, a deferred wake of another agent (an
 * ex-assignee) never counts, and a queued/scheduled holder of another agent is
 * not valid: admission cancels it instead of running it. A running holder of
 * any agent is valid because it releases the lock and promotes on exit.
 */
export function isDeferredWakeLiveExecutionPath(input: {
  wake: DeferredWakeLivenessWake;
  issue: DeferredWakeLivenessIssue;
  holderRuns: readonly DeferredWakeLivenessHolderRun[];
  now: Date | number;
}) {
  const { wake, issue } = input;
  if (wake.companyId !== issue.companyId || wake.issueId !== issue.id) return false;
  const assigneeAgentId = issue.assigneeAgentId ?? null;
  if (assigneeAgentId && wake.agentId !== assigneeAgentId) return false;

  const hasHolder = input.holderRuns.some((run) =>
    run.companyId === issue.companyId &&
    run.issueId === issue.id &&
    (DEFERRED_WAKE_HOLDER_RUN_STATUSES as readonly string[]).includes(run.status) &&
    (run.status === "running" || !assigneeAgentId || run.agentId === assigneeAgentId)
  );
  if (hasHolder) return true;

  const createdAtMs = toMs(wake.createdAt);
  const nowMs = typeof input.now === "number" ? input.now : input.now.getTime();
  return createdAtMs != null && nowMs - createdAtMs < DEFERRED_WAKE_FRESH_MS;
}
