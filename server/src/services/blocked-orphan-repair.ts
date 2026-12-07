import { and, asc, eq } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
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
 * - After the commit, the agent assignee gets exactly one wake for that task
 *   (idempotency key per task). Tasks without an agent assignee get no wake.
 * - Tasks that gained a valid path in the meantime are left untouched; the
 *   path is re-checked under the row lock before writing.
 * - Idempotent: a second run finds no orphan and writes nothing.
 */

export const BLOCKED_ORPHAN_REPAIR_ACTION = "issue.blocked_orphan_repaired";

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

export interface BlockedOrphanRepairReport {
  applied: boolean;
  blockedTotal: number;
  withPath: number;
  withPathByKind: Partial<Record<BlockedPathKind, number>>;
  orphans: BlockedOrphan[];
  wakesQueued: number;
}

const AUDIT_BODY =
  "Paperclip ha riportato questo task da `blocked` a `todo` (AGE-8414): era fermo senza bloccatori aperti, " +
  "senza interazioni o approvazioni pendenti e senza un motivo strutturato con responsabile e azione, " +
  "quindi nessuno lo avrebbe mai svegliato. Se è davvero bloccato, rimettilo in `blocked` indicando " +
  "il task che blocca, un'interazione/approvazione, oppure `unblockDescriptor` con responsabile e azione concreta.";

export function blockedOrphanRepairService(db: Db, deps: { heartbeat: BlockedOrphanWakeup }) {
  async function scan(companyId?: string | null) {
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

  async function run(options: { companyId?: string | null; apply: boolean }): Promise<BlockedOrphanRepairReport> {
    const scanned = await scan(options.companyId);
    const withPath = Object.values(scanned.withPathByKind).reduce((sum, n) => sum + (n ?? 0), 0);
    if (!options.apply) {
      return { applied: false, blockedTotal: scanned.blockedTotal, withPath, withPathByKind: scanned.withPathByKind, orphans: scanned.orphans, wakesQueued: 0 };
    }
    const svc = issueService(db);
    const repaired: BlockedOrphan[] = [];
    let wakesQueued = 0;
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
          actorId: "blocked_orphan_repair",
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
      if (!done) continue;
      repaired.push(done);
      if (done.assigneeAgentId) {
        await deps.heartbeat.wakeup(done.assigneeAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "blocked_orphan_repaired",
          payload: { issueId: done.issueId, mutation: "blocked_orphan_repair" },
          idempotencyKey: `blocked_orphan_repair:${done.issueId}`,
          requestedByActorType: "system",
          requestedByActorId: "blocked_orphan_repair",
          contextSnapshot: { issueId: done.issueId, source: "blocked_orphan_repair" },
        });
        wakesQueued += 1;
      }
    }
    return {
      applied: true,
      blockedTotal: scanned.blockedTotal,
      withPath,
      withPathByKind: scanned.withPathByKind,
      orphans: repaired,
      wakesQueued,
    };
  }

  return {
    preview: (options: { companyId?: string | null } = {}) => run({ ...options, apply: false }),
    apply: (options: { companyId?: string | null } = {}) => run({ ...options, apply: true }),
  };
}
