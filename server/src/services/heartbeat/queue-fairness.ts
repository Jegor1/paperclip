/**
 * Fairness rules of the per-agent run queue (AGE-11875).
 *
 * A saturated agent (maxConcurrentRuns=1, dozens of queued runs on distinct
 * issues) used to serve strictly "in progress, then priority, then age", so a
 * steady flow of newer higher-priority runs starved the oldest ones forever,
 * and its slot count never grew even when the instance was nearly idle.
 */
export const QUEUE_AGING_MS = 15 * 60_000;
/** More queued runs than this makes the agent eligible for extra slots. */
export const ADAPTIVE_QUEUE_DEPTH = 10;
export const ADAPTIVE_MAX_CONCURRENT_RUNS = 3;

type QueuedRunLike = { createdAt: Date; contextSnapshot: unknown };
type ReadinessLike = { isDependencyReady?: boolean } | null | undefined;
type IssueLike = { status?: string | null; priority?: string | null } | null | undefined;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function issueIdOf(run: QueuedRunLike): string | null {
  const snapshot = run.contextSnapshot as { issueId?: unknown } | null | undefined;
  return typeof snapshot?.issueId === "string" && snapshot.issueId.length > 0 ? snapshot.issueId : null;
}

/**
 * Orders queued runs for claiming: ready in_progress work, ready todo work,
 * issue-less runs, dependency-blocked runs; inside a class by priority, then
 * age. A ready run queued longer than QUEUE_AGING_MS goes before every younger
 * run regardless of class or priority (oldest first among the aged ones).
 */
export function prioritizeQueuedRuns<T extends QueuedRunLike>(input: {
  queuedRuns: readonly T[];
  dependencyReadiness: ReadonlyMap<string, ReadinessLike>;
  issueById: ReadonlyMap<string, IssueLike>;
  now: number;
  agingMs?: number;
}): T[] {
  const agingMs = input.agingMs ?? QUEUE_AGING_MS;
  const classify = (run: T) => {
    const issueId = issueIdOf(run);
    const ready = issueId ? (input.dependencyReadiness.get(issueId)?.isDependencyReady ?? true) : true;
    const issue = issueId ? input.issueById.get(issueId) : null;
    const rank = issueId ? (ready ? (issue?.status === "in_progress" ? 0 : 1) : 3) : 2;
    return {
      rank,
      priority: PRIORITY_RANK[issue?.priority ?? ""] ?? 4,
      aged: rank !== 3 && input.now - run.createdAt.getTime() >= agingMs,
      createdAt: run.createdAt.getTime(),
    };
  };
  const keyed = input.queuedRuns.map((run) => ({ run, ...classify(run) }));
  keyed.sort((left, right) => {
    if (left.aged !== right.aged) return left.aged ? -1 : 1;
    if (left.aged) return left.createdAt - right.createdAt;
    if (left.rank !== right.rank) return left.rank - right.rank;
    if (left.priority !== right.priority) return left.priority - right.priority;
    return left.createdAt - right.createdAt;
  });
  return keyed.map((entry) => entry.run);
}

/**
 * Per-agent concurrency, adaptive to backlog: an agent with a deep queue may
 * use up to ADAPTIVE_MAX_CONCURRENT_RUNS slots while the instance is below half
 * of its global cap. The global admission lock still enforces the global cap.
 */
export function effectiveMaxConcurrentRuns(input: {
  policyMax: number;
  queuedCount: number;
  globalRunning: number;
  globalLimit: number;
}): number {
  if (input.queuedCount <= ADAPTIVE_QUEUE_DEPTH) return input.policyMax;
  if (input.globalRunning >= input.globalLimit * 0.5) return input.policyMax;
  return Math.max(input.policyMax, ADAPTIVE_MAX_CONCURRENT_RUNS);
}
