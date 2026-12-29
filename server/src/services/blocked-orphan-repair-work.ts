import { and, asc, eq, gt } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import { blockedOrphanRepairService, type BlockedOrphanRepairReport, type BlockedOrphanWakeup } from "./blocked-orphan-repair.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";

const BLOCKED_ORPHAN_GRACE_MS = 3 * 60 * 60 * 1000;
const OWED_WAKE_RETRY_MS = 60_000;

/** Restore legacy orphan work at startup, then sleep until a real task deadline or a write notification. */
export function registerBlockedOrphanRepairWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  heartbeat: BlockedOrphanWakeup,
  canRun: () => boolean,
  onResult: (report: BlockedOrphanRepairReport) => void,
) {
  const repair = blockedOrphanRepairService(db, { heartbeat });
  let owedWakeRetryAt: number | null = null;
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.blockedOrphanRepair, {
    retryMs: OWED_WAKE_RETRY_MS,
    minimumSpacingMs: OWED_WAKE_RETRY_MS,
    notificationCoalesceMs: 1_000,
    canRun,
    run: async (signal) => {
      if (signal.aborted) return;
      const report = await repair.apply({ minBlockedMs: BLOCKED_ORPHAN_GRACE_MS });
      owedWakeRetryAt = report.pendingWakes > 0 ? Date.now() + OWED_WAKE_RETRY_MS : null;
      onResult(report);
    },
    next: async () => {
      const [youngestDue] = await db.select({ blockedTransitionAt: issues.blockedTransitionAt })
        .from(issues)
        .where(and(
          eq(issues.status, "blocked"),
          gt(issues.blockedTransitionAt, new Date(Date.now() - BLOCKED_ORPHAN_GRACE_MS)),
        ))
        .orderBy(asc(issues.blockedTransitionAt))
        .limit(1);
      const blockedDeadline = youngestDue?.blockedTransitionAt
        ? youngestDue.blockedTransitionAt.getTime() + BLOCKED_ORPHAN_GRACE_MS
        : null;
      if (blockedDeadline === null) return owedWakeRetryAt;
      if (owedWakeRetryAt === null) return blockedDeadline;
      return Math.min(blockedDeadline, owedWakeRetryAt);
    },
  });
}
