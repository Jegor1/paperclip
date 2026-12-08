import { and, asc, eq, inArray, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, agents, heartbeatRuns, issues } from "@paperclipai/db";
import { enrichPromotedWakeContext } from "../../modules/wake-queue/domain/context.js";
import { getExecutionBlocker } from "../execution-blocker.js";
import { publishActivity, type ActivityPublication } from "../activity-log.js";
import {
  executeIssuePostCommitActions,
  issueService,
  type IssuePostCommitAction,
} from "../issues.js";
import {
  DEFERRED_WAKE_FRESH_MS,
  DEFERRED_WAKE_HOLDER_RUN_STATUSES,
} from "./deferred-wake-liveness.js";

// An orphaned deferred wake (no holder left to promote it, AGE-7073) is the
// assignee's pending work. Recovery promotes that same row instead of
// dispatching a second wake next to it (AGE-7074, case AGE-6889). Each
// promotion is counted on the wake so one row cannot be promoted forever.
export const ORPHAN_DEFERRED_PROMOTION_MAX_ATTEMPTS = 3;
export const ORPHAN_DEFERRED_PROMOTION_ATTEMPTS_KEY = "orphanDeferredPromotionAttempts";

const DEFERRED_WAKE_STATUS = "deferred_issue_execution";
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";

export type OrphanDeferredPromotionOutcome =
  | { kind: "none"; cancelledExAssigneeWakeIds: string[] }
  | { kind: "waiting"; cancelledExAssigneeWakeIds: string[] }
  | {
      kind: "exhausted";
      wakeId: string;
      blockedIssue: typeof issues.$inferSelect;
      cancelledExAssigneeWakeIds: string[];
    }
  | {
      kind: "promoted";
      wakeId: string;
      run: typeof heartbeatRuns.$inferSelect;
      cancelledExAssigneeWakeIds: string[];
    };

export interface OrphanDeferredPromotionHooks {
  resolveResponsibleUserId(input: {
    companyId: string;
    issueId: string;
    contextSnapshot: Record<string, unknown>;
    requestedByActorType: "user" | "agent" | "system" | null;
    requestedByActorId: string | null;
    source: string | null;
    triggerDetail: string | null;
  }): Promise<string | null>;
  resolveSessionBefore?(input: {
    agent: typeof agents.$inferSelect;
    taskKey: string | null;
  }): Promise<string | null>;
  /** Test seam: runs inside the transaction, after the capped wake is failed and before the issue is blocked. */
  afterWakeExhausted?(wakeId: string): Promise<void>;
}

function readAttempts(payload: Record<string, unknown> | null | undefined) {
  const value = payload?.[ORPHAN_DEFERRED_PROMOTION_ATTEMPTS_KEY];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function normalizeAgentNameKey(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Promotes the assignee's oldest orphaned deferred wake on a `todo` issue to
 * a queued run, reusing the wake row. Runs in one transaction that locks the
 * issue row, so a concurrent sweep, run claim or reassignment either finishes
 * first (and this sees its holder/assignee) or waits for this one; the
 * deferred -> queued compare-and-set decides any remaining tie.
 *
 * Assignment wakes of former assignees are cancelled in the same pass: they
 * are never a valid path for the current assignee.
 */
export async function promoteOrphanDeferredWake(
  db: Db,
  input: { companyId: string; issueId: string; now?: Date },
  hooks: OrphanDeferredPromotionHooks,
): Promise<OrphanDeferredPromotionOutcome> {
  const now = input.now ?? new Date();
  const { companyId, issueId } = input;

  const activityPublications: ActivityPublication[] = [];
  const postCommitActions: IssuePostCommitAction[] = [];
  const outcome = await db.transaction(async (rawTx): Promise<OrphanDeferredPromotionOutcome> => {
    const tx = rawTx as unknown as Db;
    await tx.execute(sql`
      select id from issues
      where company_id = ${companyId} and id = ${issueId}
      for update
    `);
    const [issue] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    const assigneeAgentId = issue?.assigneeAgentId ?? null;
    if (!issue || issue.status !== "todo" || issue.hiddenAt || issue.assigneeUserId || !assigneeAgentId) {
      return { kind: "none", cancelledExAssigneeWakeIds: [] };
    }

    const issueWake = and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
    );

    const cancelledExAssigneeWakeIds = await tx
      .update(agentWakeupRequests)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: "Assignment wake of a former assignee no longer applies",
        updatedAt: now,
      })
      .where(
        and(
          issueWake,
          ne(agentWakeupRequests.agentId, assigneeAgentId),
          or(eq(agentWakeupRequests.source, "assignment"), eq(agentWakeupRequests.reason, "issue_assigned")),
        ),
      )
      .returning({ id: agentWakeupRequests.id })
      .then((rows) => rows.map((row) => row.id));

    const [holder] = await tx
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, [...DEFERRED_WAKE_HOLDER_RUN_STATUSES]),
          or(
            eq(heartbeatRuns.nativeIssueId, issueId),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          ),
        ),
      )
      .limit(1);
    if (holder) return { kind: "waiting", cancelledExAssigneeWakeIds };
    // A reconciliation hold is why these wakes were deferred. Promoting one
    // only creates a run the dispatch gate cancels with
    // execution_reconciliation_required, and spends the wake's attempt
    // budget (AGE-8750). Keep it parked, attempts untouched, until the hold
    // clears; the next sweep then delivers it exactly once.
    if (await getExecutionBlocker(tx, companyId, issueId)) {
      return { kind: "waiting", cancelledExAssigneeWakeIds };
    }

    const [wake] = await tx
      .select()
      .from(agentWakeupRequests)
      .where(
        and(
          issueWake,
          eq(agentWakeupRequests.agentId, assigneeAgentId),
          lte(agentWakeupRequests.createdAt, new Date(now.getTime() - DEFERRED_WAKE_FRESH_MS)),
        ),
      )
      .orderBy(asc(agentWakeupRequests.createdAt), asc(agentWakeupRequests.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!wake) {
      const [fresh] = await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(and(issueWake, eq(agentWakeupRequests.agentId, assigneeAgentId)))
        .limit(1);
      return { kind: fresh ? "waiting" : "none", cancelledExAssigneeWakeIds };
    }

    const payload = asRecord(wake.payload);
    const attempts = readAttempts(payload);
    if (attempts >= ORPHAN_DEFERRED_PROMOTION_MAX_ATTEMPTS) {
      // Failing the wake and blocking the issue share this transaction and its
      // issue lock: status, assignee and holders were checked under that lock,
      // so a reassignment or a new run cannot land between the two writes.
      const failed = await tx
        .update(agentWakeupRequests)
        .set({
          status: "failed",
          finishedAt: now,
          error: `Orphaned deferred wake was promoted ${attempts} times without a run taking over`,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentWakeupRequests.id, wake.id),
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
          ),
        )
        .returning({ id: agentWakeupRequests.id });
      if (failed.length === 0) return { kind: "waiting", cancelledExAssigneeWakeIds };
      await hooks.afterWakeExhausted?.(wake.id);
      const blockedIssue = await issueService(db).update(
        issueId,
        { status: "blocked", companyGuard: companyId },
        tx,
        activityPublications,
        postCommitActions,
      );
      if (!blockedIssue) throw new Error(`Issue ${issueId} vanished under its own row lock`);
      return { kind: "exhausted", wakeId: wake.id, blockedIssue, cancelledExAssigneeWakeIds };
    }

    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, assigneeAgentId)));
    if (!agent) return { kind: "none", cancelledExAssigneeWakeIds };

    const promotedPayload = { ...payload };
    delete promotedPayload[DEFERRED_WAKE_CONTEXT_KEY];
    delete promotedPayload["queuedCommentInterrupt"];
    const reason = wake.reason ?? "issue_execution_promoted";
    const source = wake.source ?? "automation";
    const { contextSnapshot, taskKey } = enrichPromotedWakeContext({
      contextSnapshot: {
        issueId,
        taskId: issueId,
        ...asRecord(payload[DEFERRED_WAKE_CONTEXT_KEY]),
        orphanDeferredPromotion: { wakeId: wake.id, attempt: attempts + 1 },
      },
      reason,
      source,
      triggerDetail: wake.triggerDetail ?? null,
      payload: promotedPayload,
    });

    const responsibleUserId = await hooks.resolveResponsibleUserId({
      companyId,
      issueId,
      contextSnapshot,
      requestedByActorType: (wake.requestedByActorType as "user" | "agent" | "system" | null) ?? null,
      requestedByActorId: wake.requestedByActorId ?? null,
      source,
      triggerDetail: wake.triggerDetail ?? null,
    });
    if (!responsibleUserId) return { kind: "none", cancelledExAssigneeWakeIds };

    const claimed = await tx
      .update(agentWakeupRequests)
      .set({
        status: "queued",
        reason: "issue_execution_promoted",
        payload: { ...payload, [ORPHAN_DEFERRED_PROMOTION_ATTEMPTS_KEY]: attempts + 1 },
        claimedAt: null,
        finishedAt: null,
        error: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentWakeupRequests.id, wake.id),
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.agentId, assigneeAgentId),
          eq(agentWakeupRequests.status, DEFERRED_WAKE_STATUS),
        ),
      )
      .returning({ id: agentWakeupRequests.id });
    if (claimed.length === 0) return { kind: "waiting", cancelledExAssigneeWakeIds };

    const sessionBefore = hooks.resolveSessionBefore
      ? await hooks.resolveSessionBefore({ agent, taskKey })
      : null;
    const [run] = await tx
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        invocationSource: source,
        triggerDetail: wake.triggerDetail ?? null,
        status: "queued",
        wakeupRequestId: wake.id,
        contextSnapshot,
        responsibleUserId,
        sessionIdBefore: sessionBefore,
      })
      .returning();

    await tx
      .update(agentWakeupRequests)
      .set({ runId: run!.id, updatedAt: now })
      .where(and(eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, companyId)));

    // No holder is queued, running or retrying, so any lock left on the issue
    // belongs to a finished run and is stale.
    await tx
      .update(issues)
      .set({
        executionRunId: run!.id,
        executionAgentNameKey: normalizeAgentNameKey(agent.name),
        executionLockedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.id, issueId),
          eq(issues.assigneeAgentId, agent.id),
        ),
      );

    return { kind: "promoted", wakeId: wake.id, run: run!, cancelledExAssigneeWakeIds };
  });
  for (const publication of activityPublications) publishActivity(publication);
  await executeIssuePostCommitActions(db, postCommitActions);
  return outcome;
}
