import { expect, it } from "vitest";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

const stopped = {
  runtimeMode: "legacy", status: "cancelled", errorCode: "cancelled",
  resultJson: {
    executionCancellation: { state: "acknowledged" },
    executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" },
  },
};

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
