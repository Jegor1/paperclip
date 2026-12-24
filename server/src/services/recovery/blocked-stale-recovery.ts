import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  approvals,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { issueService } from "../issues.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { logger } from "../../middleware/logger.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";

/**
 * AGE-11038. Un task `blocked` resta fermo per sempre se nessun meccanismo
 * sveglia qualcuno: bloccanti gia' chiusi, nessun bloccante, bloccante in
 * backlog o fermo da giorni. Questo passaggio periodico li recupera:
 *  A. tutti i bloccanti chiusi e pronti -> `todo`, commento, wake;
 *  B. nessun bloccante vivo ne' attesa pendente -> wake all'assegnatario;
 *  C. bloccante in backlog / senza agente / fermo da troppo -> commento sul
 *     bloccante e wake all'agente del bloccante (o del task bloccato).
 * Mai su task di utenti umani; throttle per task; limite per giro.
 */
export const BLOCKED_STALE_RECOVERY_ACTION = "issue.blocked_stale_recovery_emitted";
export const BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON = "blocked_blockers_resolved";
export const BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON = "blocked_without_live_blocker";
export const BLOCKED_BLOCKER_STALE_WAKE_REASON = "blocked_blocker_stale";
export const BLOCKED_STALE_RECOVERY_WAKE_REASONS = [
  BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON,
  BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON,
  BLOCKED_BLOCKER_STALE_WAKE_REASON,
] as const;

const ACTOR_ID = "blocked_stale_recovery";
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_THROTTLE_HOURS = 24;
const DEFAULT_LIMIT = 50;
const STALE_BLOCKER_MS = 3 * 24 * HOUR_MS;
const CANDIDATE_SCAN_LIMIT = 5000;
const CHUNK = 500;

export function readBlockedRecoveryConfig(env: Record<string, string | undefined> = process.env) {
  const flag = env.PAPERCLIP_BLOCKED_RECOVERY_ENABLED?.trim().toLowerCase();
  const enabled = !(flag === "false" || flag === "0" || flag === "off" || flag === "no");
  const hours = Number(env.PAPERCLIP_BLOCKED_RECOVERY_THROTTLE_HOURS);
  const limit = Number(env.PAPERCLIP_BLOCKED_RECOVERY_LIMIT);
  return {
    enabled,
    throttleMs: (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_THROTTLE_HOURS) * HOUR_MS,
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT,
  };
}

export interface BlockedClassifierBlocker {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: Date;
}

export interface BlockedClassifierInput {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  unblockDescriptor: unknown;
  hasPendingWait: boolean;
  dependencyReady: boolean;
  blockers: BlockedClassifierBlocker[];
}

export type BlockedClassification =
  | { kind: "skip" }
  | { kind: "blockers_resolved" }
  | { kind: "no_live_blocker" }
  | { kind: "blocker_stale"; blockerIndex: number };

function isClosed(status: string) {
  return status === "done" || status === "cancelled";
}

function hasAgentOwnerDescriptor(descriptor: unknown) {
  if (!descriptor || typeof descriptor !== "object") return false;
  const owner = (descriptor as Record<string, unknown>).owner;
  if (!owner || typeof owner !== "object") return false;
  const agentId = (owner as Record<string, unknown>).agentId;
  return typeof agentId === "string" && agentId.length > 0;
}

export function classifyBlockedIssue(
  input: BlockedClassifierInput,
  now: Date,
  staleBlockerMs: number,
): BlockedClassification {
  if (!input.assigneeAgentId || input.assigneeUserId) return { kind: "skip" };
  if (input.hasPendingWait) return { kind: "skip" };

  if (input.blockers.length > 0 && input.blockers.every((b) => isClosed(b.status))) {
    return input.dependencyReady ? { kind: "blockers_resolved" } : { kind: "skip" };
  }

  const open = input.blockers
    .map((blocker, index) => ({ blocker, index }))
    .filter(({ blocker }) => !isClosed(blocker.status));

  if (open.length === 0) {
    return hasAgentOwnerDescriptor(input.unblockDescriptor) ? { kind: "skip" } : { kind: "no_live_blocker" };
  }

  const cutoff = now.getTime() - staleBlockerMs;
  const isHealthy = ({ blocker }: { blocker: BlockedClassifierBlocker }) =>
    blocker.status !== "backlog" &&
    Boolean(blocker.assigneeAgentId || blocker.assigneeUserId) &&
    blocker.updatedAt.getTime() >= cutoff;
  if (open.some(isHealthy)) return { kind: "skip" };
  return { kind: "blocker_stale", blockerIndex: open[0]!.index };
}

type Wakeup = (
  agentId: string,
  opts: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
  },
) => Promise<{ id: string } | null>;

export interface BlockedStaleRecoveryDeps {
  enqueueWakeup: Wakeup;
  /** True se il task ha gia' un run attivo o un wake in coda. */
  isIssueBusy?: (companyId: string, issueId: string, agentId: string) => Promise<boolean>;
}

export interface BlockedStaleRecoveryOptions {
  now?: Date;
  companyId?: string | null;
  runId?: string | null;
  enabled?: boolean;
  throttleMs?: number;
  limit?: number;
  staleBlockerMs?: number;
}

function chunks<T>(items: T[], size = CHUNK) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function reconcileBlockedStaleIssues(
  db: Db,
  deps: BlockedStaleRecoveryDeps,
  opts: BlockedStaleRecoveryOptions = {},
) {
  const config = readBlockedRecoveryConfig();
  const enabled = opts.enabled ?? config.enabled;
  const throttleMs = opts.throttleMs ?? config.throttleMs;
  const limit = opts.limit ?? config.limit;
  const staleBlockerMs = opts.staleBlockerMs ?? STALE_BLOCKER_MS;
  const now = opts.now ?? new Date();
  const result = {
    checked: 0,
    unblocked: 0,
    woken: 0,
    blockerStale: 0,
    throttled: 0,
    busySkipped: 0,
    pauseHoldSkipped: 0,
    limitSkipped: 0,
    wakeDeferred: 0,
    failed: 0,
    issueIds: [] as string[],
  };
  if (!enabled) return result;

  const filters = [
    eq(issues.status, "blocked"),
    isNotNull(issues.assigneeAgentId),
    isNull(issues.assigneeUserId),
    isNull(issues.conversationAgentId),
    visibleIssueCondition(),
  ];
  if (opts.companyId) filters.push(eq(issues.companyId, opts.companyId));

  const candidates = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      unblockDescriptor: issues.unblockDescriptor,
    })
    .from(issues)
    .where(and(...filters))
    .orderBy(sql`${issues.blockedTransitionAt} asc nulls first`, asc(issues.id))
    .limit(CANDIDATE_SCAN_LIMIT);
  result.checked = candidates.length;
  if (candidates.length === 0) return result;

  const ids = candidates.map((c) => c.id);
  const issuesSvc = issueService(db);

  // Throttle: ultimo giro per ciascun task, confrontato sull'istante registrato nei dettagli.
  const throttleCutoff = new Date(now.getTime() - throttleMs).toISOString();
  const throttled = new Set<string>();
  for (const part of chunks(ids)) {
    const rows = await db
      .select({ entityId: activityLog.entityId })
      .from(activityLog)
      .where(and(
        eq(activityLog.action, BLOCKED_STALE_RECOVERY_ACTION),
        inArray(activityLog.entityId, part),
        sql`${activityLog.details} ->> 'emittedAt' >= ${throttleCutoff}`,
      ));
    for (const row of rows) throttled.add(row.entityId);
  }

  const blockersByIssue = new Map<string, Array<BlockedClassifierBlocker & {
    id: string; identifier: string | null; title: string;
  }>>();
  for (const part of chunks(ids)) {
    const rows = await db
      .select({
        dependentId: issueRelations.relatedIssueId,
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        updatedAt: issues.updatedAt,
      })
      .from(issueRelations)
      .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
      .where(and(eq(issueRelations.type, "blocks"), inArray(issueRelations.relatedIssueId, part)))
      .orderBy(asc(issues.id));
    for (const row of rows) {
      const list = blockersByIssue.get(row.dependentId) ?? [];
      list.push(row);
      blockersByIssue.set(row.dependentId, list);
    }
  }

  const pendingWait = new Set<string>();
  for (const part of chunks(ids)) {
    const interactions = await db
      .select({ issueId: issueThreadInteractions.issueId })
      .from(issueThreadInteractions)
      .where(and(eq(issueThreadInteractions.status, "pending"), inArray(issueThreadInteractions.issueId, part)));
    for (const row of interactions) pendingWait.add(row.issueId);
    const pendingApprovals = await db
      .select({ issueId: issueApprovals.issueId })
      .from(issueApprovals)
      .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
      .where(and(
        inArray(issueApprovals.issueId, part),
        inArray(approvals.status, ["pending", "revision_requested"]),
      ));
    for (const row of pendingApprovals) pendingWait.add(row.issueId);
  }

  const readiness = new Map<string, boolean>();
  const byCompany = new Map<string, string[]>();
  for (const c of candidates) {
    const list = byCompany.get(c.companyId) ?? [];
    list.push(c.id);
    byCompany.set(c.companyId, list);
  }
  for (const [companyId, companyIds] of byCompany) {
    for (const part of chunks(companyIds)) {
      const map = await issuesSvc.listDependencyReadiness(companyId, part);
      for (const [issueId, r] of map) readiness.set(issueId, r.isDependencyReady);
    }
  }

  const bucket = Math.floor(now.getTime() / throttleMs);
  let acted = 0;
  for (const candidate of candidates) {
    const agentId = candidate.assigneeAgentId;
    if (!agentId) continue;
    const blockers = blockersByIssue.get(candidate.id) ?? [];
    const verdict = classifyBlockedIssue(
      {
        assigneeAgentId: agentId,
        assigneeUserId: candidate.assigneeUserId,
        unblockDescriptor: candidate.unblockDescriptor,
        hasPendingWait: pendingWait.has(candidate.id),
        dependencyReady: readiness.get(candidate.id) ?? blockers.length === 0,
        blockers,
      },
      now,
      staleBlockerMs,
    );
    if (verdict.kind === "skip") continue;
    if (throttled.has(candidate.id)) {
      result.throttled += 1;
      continue;
    }
    if (acted >= limit) {
      result.limitSkipped += 1;
      continue;
    }

    try {
      if (deps.isIssueBusy && (await deps.isIssueBusy(candidate.companyId, candidate.id, agentId))) {
        result.busySkipped += 1;
        continue;
      }
      if (await isAutomaticRecoverySuppressedByPauseHold(db, candidate.companyId, candidate.id)) {
        result.pauseHoldSkipped += 1;
        continue;
      }
      acted += 1;

      const label = candidate.identifier ?? candidate.id;
      let wakeAgentId = agentId;
      let wakeIssueId = candidate.id;
      let reason: string;
      let detail: Record<string, unknown> = {};

      if (verdict.kind === "blockers_resolved") {
        reason = BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON;
        await issuesSvc.addComment(
          candidate.id,
          "Tutti i bloccanti di questo task sono chiusi (done o cancelled) ma il task era rimasto in `blocked`. Lo riporto a `todo`: riprendi il lavoro oppure, se serve altro, indica il nuovo bloccante.",
          {},
          { authorType: "system" },
        );
        await issuesSvc.update(candidate.id, { status: "todo" });
        result.unblocked += 1;
        detail = { blockerIssueIds: blockers.map((b) => b.id) };
      } else if (verdict.kind === "no_live_blocker") {
        reason = BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON;
        await issuesSvc.addComment(
          candidate.id,
          "Questo task è in `blocked` ma non ha nessun bloccante vivo né una richiesta pendente, quindi nessuno lo riprenderebbe. Decidi ora: crea il bloccante giusto (assegnato a un agente) oppure riprendi il lavoro portandolo in `todo` o `in_progress`.",
          {},
          { authorType: "system" },
        );
      } else {
        reason = BLOCKED_BLOCKER_STALE_WAKE_REASON;
        const blocker = blockers[verdict.blockerIndex]!;
        const blockerLabel = blocker.identifier ?? blocker.id;
        const why =
          blocker.status === "backlog"
            ? "è in backlog"
            : !blocker.assigneeAgentId && !blocker.assigneeUserId
              ? "non ha nessuno assegnato"
              : `è fermo dal ${blocker.updatedAt.toISOString().slice(0, 10)}`;
        await issuesSvc.addComment(
          blocker.id,
          `Questo task blocca ${label} da tempo e ${why}. Va ripreso, assegnato oppure sostituito, altrimenti ${label} resta fermo.`,
          {},
          { authorType: "system" },
        );
        if (blocker.assigneeAgentId && blocker.status !== "backlog") {
          wakeAgentId = blocker.assigneeAgentId;
          wakeIssueId = blocker.id;
        } else {
          await issuesSvc.addComment(
            candidate.id,
            `Il bloccante ${blockerLabel} («${blocker.title}») ${why}. Decidi: rimuovi la relazione, sostituisci il bloccante con un task attivo o chiedi di riattivarlo.`,
            {},
            { authorType: "system" },
          );
        }
        result.blockerStale += 1;
        detail = { blockerIssueId: blocker.id };
      }

      const wake = await deps.enqueueWakeup(wakeAgentId, {
        source: "automation",
        triggerDetail: "system",
        reason,
        payload: { issueId: wakeIssueId, dependentIssueId: candidate.id, ...detail },
        idempotencyKey: `blocked-stale-recovery:${reason}:${candidate.id}:${bucket}`,
        requestedByActorType: "system",
        requestedByActorId: ACTOR_ID,
        contextSnapshot: {
          issueId: wakeIssueId,
          taskId: wakeIssueId,
          wakeReason: reason,
          source: "blocked_stale_recovery",
          dependentIssueId: candidate.id,
          ...detail,
        },
      });
      // Il commento e' gia' scritto: si marca comunque il giro, cosi' un wake
      // rifiutato (wake su richiesta spento, budget) non produce un commento
      // nuovo ad ogni passaggio.
      if (!wake) result.wakeDeferred += 1;
      else if (verdict.kind === "no_live_blocker") result.woken += 1;
      await markEmitted(db, candidate, agentId, reason, now, opts.runId ?? null, wake?.id);
      result.issueIds.push(candidate.id);
    } catch (err) {
      result.failed += 1;
      logger.error({ err, issueId: candidate.id }, "blocked stale recovery failed");
    }
  }

  if (result.unblocked + result.woken + result.blockerStale > 0) {
    logger.warn({ ...result, issueIds: undefined }, "blocked stale recovery woke stuck blocked tasks");
  }
  return result;
}

async function markEmitted(
  db: Db,
  candidate: { id: string; companyId: string },
  agentId: string,
  reason: string,
  now: Date,
  runId: string | null,
  wakeupRequestId?: string,
) {
  await logActivity(db, {
    companyId: candidate.companyId,
    actorType: "system",
    actorId: ACTOR_ID,
    agentId,
    runId,
    action: BLOCKED_STALE_RECOVERY_ACTION,
    entityType: "issue",
    entityId: candidate.id,
    details: { reason, emittedAt: now.toISOString(), ...(wakeupRequestId ? { wakeupRequestId } : {}) },
  });
}
