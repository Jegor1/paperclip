import { and, eq, isNull } from "drizzle-orm";
import { heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";

export const STALE_CONTINUATION_ERROR_CODE = "continuation_task_ownership_changed";
/** Written only by the heartbeat branch that cancels a stale continuation
 * while it builds the task context, before the adapter is entered. */
export const STALE_CONTINUATION_CANCELLED_EVENT_MESSAGE = "stale execution continuation cancelled before dispatch";

const NATIVE_PROFILE_KEYS = ["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace",
  "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"];

/** A legacy run cancelled because its continuation went stale never reached
 * the provider. The proof is the server's own pre-dispatch cancellation
 * receipt plus the absence of every launch record: adapters persist
 * `adapter.invoke` before they spawn, so a crash between spawn and the PID
 * write still leaves that event and keeps the run blocked. A stage or a
 * timestamp alone proves nothing. */
export async function isStaleContinuationCancelledBeforeDispatch(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || run.errorCode !== STALE_CONTINUATION_ERROR_CODE ||
      !run.finishedAt || !["preparing", "settled"].includes(run.executionStage ?? "")) return false;
  if (run.processPid || run.processGroupId || run.processStartedAt || run.nativeIssueId || run.nativeSessionId ||
      run.sessionIdAfter || run.runtimeModeResolvedAt) return false;
  if (run.resultJson?.workspaceRestoreFailure || run.resultJson?.workspaceRestoreRecovery ||
      hasRequiredWorkspaceRecovery(run.resultJson)) return false;
  if (NATIVE_PROFILE_KEYS.some(key => run.runnerProfileJson?.[key] != null)) return false;
  const [coordinator] = await db.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations)
    .where(and(eq(nativeRunFinalizations.companyId, run.companyId), eq(nativeRunFinalizations.runId, run.id))).limit(1);
  if (coordinator) return false;
  const runEvents = and(eq(heartbeatRunEvents.companyId, run.companyId), eq(heartbeatRunEvents.runId, run.id));
  const [receipt] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(runEvents,
    eq(heartbeatRunEvents.eventType, "lifecycle"), eq(heartbeatRunEvents.stream, "system"),
    eq(heartbeatRunEvents.message, STALE_CONTINUATION_CANCELLED_EVENT_MESSAGE), isNull(heartbeatRunEvents.sourceEventId),
  )).limit(1);
  if (!receipt) return false;
  const [started] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents)
    .where(and(runEvents, executionStartedEventPredicate())).limit(1);
  return !started;
}
