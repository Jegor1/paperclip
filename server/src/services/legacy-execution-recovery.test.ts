import { isPreDispatchReviewWait } from "./pre-dispatch-review-wait.js";
import { expect, it } from "vitest";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

const stopped = {
  runtimeMode: "legacy", status: "cancelled", errorCode: "cancelled",
  resultJson: {
    executionCancellation: { state: "acknowledged" },
    executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" },
  },
};

it.each(["workspace_git_scan_timeout", "workspace_git_scan_saturated"])("does not invent unknown provider actions after exhausted %s bootstrap retries", (errorCode) => {
  const run = { runtimeMode: "legacy", status: "failed", errorCode, scheduledRetryAttempt: 2,
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };
  expect(legacyExecutionNeedsReconciliation(run)).toBe(false);
  expect(legacyExecutionNeedsReconciliation({ ...run, resultJson: {} })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, resultJson: {
    executionRecovery: { kind: "bootstrap", providerWorkStarted: true },
  } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, errorCode: "setup_failed" })).toBe(true);
});

it("permits subscription waits only with explicit evidence that provider work never started", () => {
  const waiting = {
    runtimeMode: "legacy", status: "cancelled", errorCode: "ai_connection_busy", scheduledRetryAttempt: 12,
    resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } },
  };
  expect(legacyExecutionNeedsReconciliation(waiting)).toBe(false);
  expect(legacyExecutionNeedsReconciliation({ ...waiting, status: "failed" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...waiting, errorCode: "cancelled" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...waiting, resultJson: {} })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...waiting, resultJson: {
    executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: true },
  } })).toBe(true);
});

it("releases a reassigned queued run only with the stale gate's never-started evidence", () => {
  const reassigned = {
    runtimeMode: "legacy", status: "cancelled", errorCode: "issue_assignee_changed",
    resultJson: { stopReason: "issue_assignee_changed", executionRecovery: { kind: "stale_queued_run", providerWorkStarted: false } },
  };
  expect(legacyExecutionNeedsReconciliation(reassigned)).toBe(false);
  // An operator Stop carries no stale-gate evidence and keeps its hold.
  expect(legacyExecutionNeedsReconciliation({ ...reassigned, errorCode: null, resultJson: {
    cancelledByActorType: "user", cancelledByUserId: "local-board",
  } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...reassigned, errorCode: "issue_paused" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...reassigned, status: "failed" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...reassigned, resultJson: {
    executionRecovery: { kind: "stale_queued_run", providerWorkStarted: true },
  } })).toBe(true);
});

it("allows a confirmed interrupted checkpoint without treating ordinary cancellation as replay permission", () => {
  expect(legacyExecutionNeedsReconciliation(stopped)).toBe(false);
  expect(legacyExecutionNeedsReconciliation({ ...stopped, resultJson: {} })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...stopped, status: "failed" })).toBe(true);
});

it.each([
  { providerStopped: false }, { sessionPreserved: false }, { actionOutcomes: "unknown" },
])("retains the hold for incomplete interruption evidence: %j", (missing) => {
  expect(legacyExecutionNeedsReconciliation({ ...stopped, resultJson: {
    ...stopped.resultJson,
    executionRecovery: { ...stopped.resultJson.executionRecovery, ...missing },
  } })).toBe(true);
});

it("retains the hold until the provider actually acknowledges cancellation", () => {
  expect(legacyExecutionNeedsReconciliation({ ...stopped, resultJson: {
    ...stopped.resultJson, executionCancellation: { state: "requested" },
  } })).toBe(true);
});

 it("continues a conversation without requiring receipts, even after automatic attempts are exhausted", () => {
  for (const status of ["failed", "timed_out", "interrupted", "cancelled"]) {
    expect(legacyExecutionNeedsReconciliation({
      runtimeMode: "legacy", status, errorCode: "process_lost", scheduledRetryAttempt: 2,
      resultJson: { conversationContinuation: "continue_conversation_v1" },
    })).toBe(false);
  }
});

it("retries a busy AI subscription only when no provider work started", () => {
   const waiting = { runtimeMode: "legacy", status: "cancelled", errorCode: "ai_connection_busy", scheduledRetryAttempt: 10,
     resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } } };
   expect(legacyExecutionNeedsReconciliation(waiting)).toBe(false);
   expect(legacyExecutionNeedsReconciliation({ ...waiting, resultJson: {} })).toBe(true);
   expect(legacyExecutionNeedsReconciliation({ ...waiting, resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: true } } })).toBe(true);
 });


it.each(["failed", "timed_out", "cancelled"])("holds an unsafe archive after %s even with conversation or bootstrap evidence", (status) => {
  expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status, errorCode: "workspace_restore_failed", resultJson: {
    workspaceRestoreFailure: "restore_unsafe_archive", conversationContinuation: "continue_conversation_v1",
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, stopReason: "max_turns",
  } })).toBe(true);
});


it("retains conversation retry eligibility for a transient restore lock timeout", () => {
  expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status: "failed", errorCode: "workspace_restore_failed", resultJson: {
    workspaceRestoreFailure: "restore_lock_timeout", conversationContinuation: "continue_conversation_v1",
  } })).toBe(false);
});


it("recognizes only an unclaimed pre-dispatch review wait receipt", () => {
  const run = { runtimeMode: "legacy", status: "cancelled", errorCode: "issue_continuation_waiting_on_review",
    startedAt: null, runtimeModeResolvedAt: null, processPid: null, processGroupId: null,
    processStartedAt: null, nativeIssueId: null, nativeSessionId: null, sessionIdAfter: null,
    controllerBootId: null, controllerLeaseExpiresAt: null, executionStage: null,
    resultJson: { stopReason: "issue_continuation_waiting_on_review", timeoutSource: "stale_queued_run_gate" } };
  expect(isPreDispatchReviewWait(run)).toBe(true);
  expect(legacyExecutionNeedsReconciliation(run)).toBe(true);
  for (const patch of [
    { startedAt: new Date() }, { processPid: 123 }, { processGroupId: 123 },
    { processStartedAt: new Date() }, { nativeSessionId: "provider-session" }, { nativeIssueId: "native-task" },
    { sessionIdAfter: "provider-session" }, { runtimeModeResolvedAt: new Date() },
    { controllerBootId: "live-controller" }, { controllerLeaseExpiresAt: new Date() }, { executionStage: "preparing" },
    { errorCode: "operator_interrupted" }, { resultJson: {} },
    { resultJson: { ...run.resultJson, stopReason: "cancelled" } },
    { resultJson: { ...run.resultJson, workspaceRestoreFailure: "restore_unsafe_archive" } },
  ]) expect(isPreDispatchReviewWait({ ...run, ...patch })).toBe(false);
});

// AGE-8749: a graceful server stop is not an unknown provider outcome when the
// adapter proves the provider stopped, its session survived and actions settled.
it("releases a clean graceful-shutdown interruption only with the adapter's settled-actions proof", () => {
  const shutdown = { ...stopped, status: "interrupted", errorCode: "server_shutdown_interrupted",
    resultJson: { ...stopped.resultJson, executionCancellation: { state: "acknowledged", forced: false } } };
  expect(legacyExecutionNeedsReconciliation(shutdown)).toBe(false);
  // Missing or partial proof keeps the hold.
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: {} })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: { executionRecovery: shutdown.resultJson.executionRecovery } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: { ...shutdown.resultJson,
    executionRecovery: { ...shutdown.resultJson.executionRecovery, actionOutcomes: "unknown" } } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: { ...shutdown.resultJson,
    executionRecovery: { ...shutdown.resultJson.executionRecovery, providerStopped: false } } })).toBe(true);
  // A forced process kill is not a clean stop.
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: { ...shutdown.resultJson,
    executionCancellation: { state: "acknowledged", forced: true } } })).toBe(true);
  // Only the graceful-shutdown interruption qualifies; process loss stays held.
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, errorCode: "process_lost" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, status: "failed" })).toBe(true);
  // A workspace that did not come back still needs repair.
  expect(legacyExecutionNeedsReconciliation({ ...shutdown, resultJson: { ...shutdown.resultJson,
    workspaceRestoreFailure: "restore_unsafe_archive" } })).toBe(true);
});
