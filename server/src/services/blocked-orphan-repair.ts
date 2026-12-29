import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, issues, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { findBlockedPath, type BlockedPathKind } from "./blocked-path.js";
import { issueService } from "./issues.js";

/**
 * Repairs `blocked` tasks that have no way out (AGE-8414): no open blocker,
 * no pending interaction/approval, no structured unblock reason and no active
 * board-owned recovery action. Nobody would ever wake them.
 *
 * - Default is a preview: nothing is written.
 * - Each orphan goes to `todo` through the issues service, with an audit
 *   comment and an activity row (`issue.blocked_orphan_repaired`).
 * - The repair activity row, written in the same transaction as `todo`, is
 *   the durable "wake owed" record. After the commit the agent assignee is
 *   woken; only a wake that was actually queued (non-null result) is recorded
 *   as `issue.blocked_orphan_wake_queued`. A wake that throws or is not
 *   queued stays owed and is retried on the next run, so each repaired task
 *   ends with exactly one queued wake. Tasks without an agent assignee, or no
 *   longer in `todo`, settle with `issue.blocked_orphan_wake_skipped`.
 * - Delivering a wake and writing its marker are not one transaction (the
 *   queue commits on its own). Each delivery runs under a per-task advisory
 *   lock and first looks for a wake request already queued with the key
 *   `blocked_orphan_repair:<issue>`: if the process died after queueing but
 *   before the marker, or another `--apply` got there first, the existing
 *   request is recorded and no second wake is queued.
 * - Tasks that gained a valid path in the meantime are left untouched; the
 *   path is re-checked under the row lock before writing.
 * - Idempotent: a second run finds no orphan and writes nothing.
 */

export const BLOCKED_ORPHAN_REPAIR_ACTION = "issue.blocked_orphan_repaired";
export const BLOCKED_ORPHAN_WAKE_QUEUED_ACTION = "issue.blocked_orphan_wake_queued";
export const BLOCKED_ORPHAN_WAKE_SKIPPED_ACTION = "issue.blocked_orphan_wake_skipped";
const ACTOR_ID = "blocked_orphan_repair";

export interface BlockedOrphanWakeup {
  wakeup: (
    agentId: string,
    opts: {
      source?: "timer" | "assignment" | "on_demand" | "automation";
      triggerDetail?: "manual" | "ping" | "callback" | "system";
      reason?: string | null;
      payload?: Record<string, unknown> | null;
      idempotencyKey?: string | null;
      requestedByActorType?: "user" | "agent" | "system";
      requestedByActorId?: string | null;
      contextSnapshot?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
}

export interface BlockedOrphan {
  companyId: string;
  issueId: string;
  identifier: string | null;
  title: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  blockedSince: string | null;
}

/** Exit code of the repair command: 2 when `--apply` leaves wakes owed. */
export function repairExitCode(report: Pick<BlockedOrphanRepairReport, "applied" | "pendingWakes">): number {
  return report.applied && report.pendingWakes > 0 ? 2 : 0;
}

export interface BlockedOrphanRepairReport {
  applied: boolean;
  blockedTotal: number;
  withPath: number;
  withPathByKind: Partial<Record<BlockedPathKind, number>>;
  orphans: BlockedOrphan[];
  /** Wakes actually queued in this run (including retries of owed wakes). */
  wakesQueued: number;
  /** Wakes attempted in this run that threw or were not queued. */
  wakesFailed: number;
  /** Repaired tasks still owed a wake after this run (retried next run). */
  pendingWakes: number;
}

const AUDIT_BODY =
  "Paperclip ha riportato questo task da `blocked` a `todo` (AGE-8414): era fermo senza bloccatori aperti, " +
  "senza interazioni o approvazioni pendenti e senza un motivo strutturato con responsabile e azione, " +
  "quindi nessuno lo avrebbe mai svegliato. Se è davvero bloccato, rimettilo in `blocked` indicando " +
  "il task che blocca, un'interazione/approvazione, oppure `unblockDescriptor` con responsabile e azione concreta.";

export function blockedOrphanRepairService(db: Db, deps: { heartbeat: BlockedOrphanWakeup }) {
  async function scan(companyId?: string | null, minBlockedMs = 0) {
    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        title: issues.title,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        unblockDescriptor: issues.unblockDescriptor,
        blockedTransitionAt: issues.blockedTransitionAt,
      })
      .from(issues)
      .where(companyId
        ? and(eq(issues.status, "blocked"), eq(issues.companyId, companyId))
        : eq(issues.status, "blocked"))
      .orderBy(asc(issues.createdAt));
    const orphans: BlockedOrphan[] = [];
    const withPathByKind: Partial<Record<BlockedPathKind, number>> = {};
    for (const row of rows) {
      // Only eligible blocked tasks need the path queries. A younger task
      // cannot be repaired during this pass even when its path is missing.
      if (minBlockedMs > 0 && row.blockedTransitionAt && Date.now() - row.blockedTransitionAt.getTime() < minBlockedMs) continue;
      const path = await findBlockedPath(db, {
        companyId: row.companyId,
        issueId: row.id,
        unblockDescriptor: row.unblockDescriptor,
        includeRecoveryAction: true,
      });
      if (path) {
        withPathByKind[path] = (withPathByKind[path] ?? 0) + 1;
        continue;
      }
      orphans.push({
        companyId: row.companyId,
        issueId: row.id,
        identifier: row.identifier,
        title: row.title,
        assigneeAgentId: row.assigneeAgentId,
        assigneeUserId: row.assigneeUserId,
        blockedSince: row.blockedTransitionAt ? row.blockedTransitionAt.toISOString() : null,
      });
    }
    return { blockedTotal: rows.length, withPathByKind, orphans };
  }

  /** Repaired tasks whose wake is not yet settled (queued or skipped). */
  async function owedWakes(companyId?: string | null) {
    const repairs = await db
      .select({ issueId: activityLog.entityId, companyId: activityLog.companyId })
      .from(activityLog)
      .where(companyId
        ? and(eq(activityLog.action, BLOCKED_ORPHAN_REPAIR_ACTION), eq(activityLog.companyId, companyId))
        : eq(activityLog.action, BLOCKED_ORPHAN_REPAIR_ACTION))
      .orderBy(asc(activityLog.createdAt));
    if (repairs.length === 0) return [];
    const settled = await db
      .select({ issueId: activityLog.entityId })
      .from(activityLog)
      .where(
        and(
          inArray(activityLog.action, [BLOCKED_ORPHAN_WAKE_QUEUED_ACTION, BLOCKED_ORPHAN_WAKE_SKIPPED_ACTION]),
          inArray(activityLog.entityId, repairs.map((r) => r.issueId)),
        ),
      );
    const settledIds = new Set(settled.map((r) => r.issueId));
    const seen = new Set<string>();
    return repairs.filter((r) => {
      if (settledIds.has(r.issueId) || seen.has(r.issueId)) return false;
      seen.add(r.issueId);
      return true;
    });
  }

  async function settleWake(
    executor: Db,
    companyId: string,
    issueId: string,
    action: string,
    details: Record<string, unknown>,
  ) {
    await logActivity(executor, {
      companyId,
      actorType: "system",
      actorId: ACTOR_ID,
      action,
      entityType: "issue",
      entityId: issueId,
      issueId,
      details: { source: "AGE-8414", ...details },
    });
  }

  function wakeKey(issueId: string) {
    return `blocked_orphan_repair:${issueId}`;
  }

  /**
   * Delivers one owed wake at most once. Runs under a per-task advisory lock
   * held until the marker commits, so concurrent runs serialize; a wake
   * request already in the queue with this task's key (left by a run that
   * stopped before its marker) settles the debt instead of a new wake.
   */
  async function deliverOwedWake(owed: { companyId: string; issueId: string }): Promise<"queued" | "failed" | "skipped" | "none"> {
    const key = wakeKey(owed.issueId);
    return db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
      const settled = await tx
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, owed.companyId),
            eq(activityLog.entityId, owed.issueId),
            inArray(activityLog.action, [BLOCKED_ORPHAN_WAKE_QUEUED_ACTION, BLOCKED_ORPHAN_WAKE_SKIPPED_ACTION]),
          ),
        )
        .limit(1);
      if (settled.length > 0) return "none";

      const existing = await tx
        .select({ id: agentWakeupRequests.id, agentId: agentWakeupRequests.agentId })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, owed.companyId),
            eq(agentWakeupRequests.idempotencyKey, key),
            ne(agentWakeupRequests.status, "skipped"),
          ),
        )
        .limit(1);
      if (existing[0]) {
        await settleWake(txDb, owed.companyId, owed.issueId, BLOCKED_ORPHAN_WAKE_QUEUED_ACTION, {
          agentId: existing[0].agentId,
          wakeupRequestId: existing[0].id,
          recoveredExistingWake: true,
        });
        return "queued";
      }

      const current = await tx
        .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(and(eq(issues.id, owed.issueId), eq(issues.companyId, owed.companyId)))
        .then((rows) => rows[0]);
      if (!current || current.status !== "todo" || !current.assigneeAgentId) {
        await settleWake(txDb, owed.companyId, owed.issueId, BLOCKED_ORPHAN_WAKE_SKIPPED_ACTION, {
          reason: !current ? "issue_missing" : current.status !== "todo" ? "issue_moved_on" : "no_agent_assignee",
          status: current?.status ?? null,
        });
        return "skipped";
      }

      let result: unknown = null;
      let error: string | null = null;
      try {
        // The queue writes on its own connection; the advisory lock stays held.
        result = await deps.heartbeat.wakeup(current.assigneeAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "blocked_orphan_repaired",
          payload: { issueId: owed.issueId, mutation: "blocked_orphan_repair" },
          idempotencyKey: key,
          requestedByActorType: "system",
          requestedByActorId: ACTOR_ID,
          contextSnapshot: { issueId: owed.issueId, source: ACTOR_ID },
        });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      if (result === null || result === undefined) {
        console.warn(
          `[blocked-orphan-repair] wake not queued for issue ${owed.issueId}; it stays owed for the next run` +
            (error ? `: ${error}` : ""),
        );
        return "failed";
      }
      await settleWake(txDb, owed.companyId, owed.issueId, BLOCKED_ORPHAN_WAKE_QUEUED_ACTION, {
        agentId: current.assigneeAgentId,
      });
      return "queued";
    });
  }

  /** Delivers every owed wake once; failures stay owed for the next run. */
  async function deliverOwedWakes(companyId?: string | null) {
    let queued = 0;
    let failed = 0;
    for (const owed of await owedWakes(companyId)) {
      const outcome = await deliverOwedWake(owed);
      if (outcome === "queued") queued += 1;
      if (outcome === "failed") failed += 1;
    }
    return { queued, failed };
  }

  async function run(options: { companyId?: string | null; minBlockedMs?: number; apply: boolean }): Promise<BlockedOrphanRepairReport> {
    const scanned = await scan(options.companyId, options.minBlockedMs ?? 0);
    const withPath = Object.values(scanned.withPathByKind).reduce((sum, n) => sum + (n ?? 0), 0);
    if (!options.apply) {
      return {
        applied: false, blockedTotal: scanned.blockedTotal, withPath, withPathByKind: scanned.withPathByKind,
        orphans: scanned.orphans, wakesQueued: 0, wakesFailed: 0,
        pendingWakes: (await owedWakes(options.companyId)).length,
      };
    }
    const svc = issueService(db);
    const repaired: BlockedOrphan[] = [];
    for (const orphan of scanned.orphans) {
      const done = await db.transaction(async (tx) => {
        const current = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, orphan.issueId), eq(issues.companyId, orphan.companyId)))
          .for("update")
          .then((rows) => rows[0]);
        if (!current || current.status !== "blocked") return null;
        // Re-check under the lock: a path may have appeared since the scan.
        const path = await findBlockedPath(tx as unknown as Db, {
          companyId: current.companyId,
          issueId: current.id,
          unblockDescriptor: current.unblockDescriptor,
          includeRecoveryAction: true,
        });
        if (path) return null;
        await svc.update(current.id, { status: "todo", companyGuard: current.companyId }, tx);
        await svc.addComment(current.id, AUDIT_BODY, {}, { authorType: "system" }, tx);
        await logActivity(tx as unknown as Db, {
          companyId: current.companyId,
          actorType: "system",
          actorId: ACTOR_ID,
          action: BLOCKED_ORPHAN_REPAIR_ACTION,
          entityType: "issue",
          entityId: current.id,
          issueId: current.id,
          details: {
            source: "AGE-8414",
            fromStatus: "blocked",
            toStatus: "todo",
            blockedSince: current.blockedTransitionAt ? current.blockedTransitionAt.toISOString() : null,
            assigneeAgentId: current.assigneeAgentId,
            assigneeUserId: current.assigneeUserId,
            clearedUnblockDescriptor: current.unblockDescriptor ?? null,
          },
        });
        return { ...orphan, assigneeAgentId: current.assigneeAgentId, assigneeUserId: current.assigneeUserId };
      });
      if (done) repaired.push(done);
    }
    // Wakes are delivered after every commit, including owed wakes of
    // earlier runs whose delivery threw or was not queued.
    const wakes = await deliverOwedWakes(options.companyId);
    return {
      applied: true,
      blockedTotal: scanned.blockedTotal,
      withPath,
      withPathByKind: scanned.withPathByKind,
      orphans: repaired,
      wakesQueued: wakes.queued,
      wakesFailed: wakes.failed,
      pendingWakes: (await owedWakes(options.companyId)).length,
    };
  }

  return {
    preview: (options: { companyId?: string | null; minBlockedMs?: number } = {}) => run({ ...options, apply: false }),
    apply: (options: { companyId?: string | null; minBlockedMs?: number } = {}) => run({ ...options, apply: true }),
  };
}
