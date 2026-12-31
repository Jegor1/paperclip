import type { GateDecision, OwnershipOutcome } from "../domain/policy.js";
import type {
  CancelStaleQueuedRunOutcome,
  PromoteScheduledRetryOutcome,
} from "./types.js";

export type DueRetryRun = {
  runId: string;
  companyId: string;
};

export type ListDueRetriesInput = {
  now: Date;
  cutoff: Date | null;
  limit: number;
};

export type EvaluateScheduledRetryGateInput = {
  runId: string;
  companyId: string;
  retryReasonOverride: string;
  now: Date;
};

/** Read-only scheduled-retry operations exposed to application use cases. */
export interface ScheduledRetryReader {
  nextScheduledRetryAt(input: { cutoff: Date | null }): Promise<number | null>;
  evaluateScheduledRetryGate(input: EvaluateScheduledRetryGateInput): Promise<GateDecision>;
  listDueRetries(input: ListDueRetriesInput): Promise<DueRetryRun[]>;
}

/** The queued-run columns the ownership decision reads. */
export type QueuedRunOwnershipSubject = {
  id: string;
  companyId: string;
  agentId: string;
  responsibleUserId: string | null;
  runtimeMode: string | null;
  resultJson: Record<string, unknown> | null;
  contextSnapshot: Record<string, unknown> | null;
  scheduledRetryReason: string | null;
};

export type DecideQueuedRunOwnershipInput = {
  /** Wake admission's transaction; it already holds the issue lock. */
  tx: unknown;
  run: QueuedRunOwnershipSubject;
};

/** Ownership of a queued run that has not claimed the issue execution lock yet. */
export interface QueuedRunOwnershipReader {
  decideQueuedRunOwnershipInTx(input: DecideQueuedRunOwnershipInput): Promise<OwnershipOutcome>;
}

export type PromoteOrCancelDueRetryInput = {
  runId: string;
  companyId: string;
  now: Date;
};

export type CancelStaleQueuedRunInput = {
  runId: string;
  companyId: string;
  now: Date;
  expectedStatus: "queued" | "running";
  issueId?: string;
};

export type DispatchResolvedInteractionInput<T> = CancelStaleQueuedRunInput & {
  reservationId: string;
  recoveryLeaseOwner?: string;
  enforceContinuationOwnership?: boolean;
  dispatch: (markDispatchStarted: () => void) => Promise<T>;
};

export type DispatchResolvedInteractionOutcome<T> =
  | { dispatched: true; resultPromise: Promise<T> }
  | { dispatched: false; admissionBlockReason: string }
  | { dispatched: false; cancellation: CancelStaleQueuedRunOutcome };

export type DeferFailedRetryInput = {
  runId: string;
  companyId: string;
  now: Date;
};

/** Semantic database operations; persistence rows and transaction handles stay inside the adapter. */
export interface RunDispatchWriter {
  promoteOrCancelDueRetry(input: PromoteOrCancelDueRetryInput): Promise<PromoteScheduledRetryOutcome>;
  cancelStaleQueuedRun(input: CancelStaleQueuedRunInput): Promise<CancelStaleQueuedRunOutcome>;
  /** Pushes a retry whose promotion threw forward with exponential backoff so it cannot starve the others. */
  deferFailedRetry?(input: DeferFailedRetryInput): Promise<void>;
  dispatchResolvedInteractionIfCurrent<T>(
    input: DispatchResolvedInteractionInput<T>,
  ): Promise<DispatchResolvedInteractionOutcome<T>>;
}
