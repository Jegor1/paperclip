import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  approvals,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { executionBlockerPredicate } from "../execution-blocker.js";
import { BACKLOG_BLOCKER_ALARM_WAKE_QUEUED_ACTION } from "./backlog-blocker-alarm.js";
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
export const BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION = "issue.blocked_stale_recovery_exhausted";
export const BLOCKED_STALE_RECOVERY_MAX_ATTEMPTS = 2;
export const NOT_INVOCABLE_AGENT_STATUSES = ["paused", "terminated", "pending_approval"];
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
const DEFAULT_LIMIT = 10;
const DEFAULT_INTERVAL_MINUTES = 10;
const STALE_BLOCKER_MS = 3 * 24 * HOUR_MS;
/** Un'attesa dichiarata dall'assegnatario stesso (owner = lui) vale solo questo tempo: poi va risvegliato. */
const SELF_OWNED_WAIT_MS = 24 * HOUR_MS;
const CANDIDATE_SCAN_LIMIT = 5000;
const CHUNK = 500;

export function readBlockedRecoveryConfig(env: Record<string, string | undefined> = process.env) {
  const flag = env.PAPERCLIP_BLOCKED_RECOVERY_ENABLED?.trim().toLowerCase();
  const enabled = !(flag === "false" || flag === "0" || flag === "off" || flag === "no");
  const hours = Number(env.PAPERCLIP_BLOCKED_RECOVERY_THROTTLE_HOURS);
  const limit = Number(env.PAPERCLIP_BLOCKED_RECOVERY_LIMIT);
  const minutes = Number(env.PAPERCLIP_BLOCKED_RECOVERY_INTERVAL_MINUTES);
  return {
    enabled,
    throttleMs: (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_THROTTLE_HOURS) * HOUR_MS,
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT,
    intervalMs: (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_INTERVAL_MINUTES) * 60_000,
  };
}

export interface BlockedClassifierBlocker {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: Date;
  coveredByBacklogAlarm?: boolean;
}

export interface BlockedClassifierInput {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  unblockDescriptor: unknown;
  hasPendingWait: boolean;
  hasExecutionHold?: boolean;
  dependencyReady: boolean;
  /** Da quando il task e' in `blocked` (blockedTransitionAt); null = sconosciuto, trattato come vecchio. */
  blockedSince?: Date | null;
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

/** Vero se l'owner del descrittore e' proprio l'agente assegnatario: nessun altro puo' aiutarlo. */
function isSelfOwnedDescriptor(descriptor: unknown, assigneeAgentId: string | null) {
  if (!assigneeAgentId || !descriptor || typeof descriptor !== "object") return false;
  const owner = (descriptor as Record<string, unknown>).owner;
  if (!owner || typeof owner !== "object") return false;
  const { agentId, userId } = owner as Record<string, unknown>;
  return agentId === assigneeAgentId && !(typeof userId === "string" && userId.length > 0);
}

function hasOwnerDescriptor(descriptor: unknown) {
  if (!descriptor || typeof descriptor !== "object") return false;
  const owner = (descriptor as Record<string, unknown>).owner;
  if (typeof owner === "string") return owner.trim().length > 0;
  if (!owner || typeof owner !== "object") return false;
  const { agentId, userId } = owner as Record<string, unknown>;
  return (typeof agentId === "string" && agentId.length > 0) || (typeof userId === "string" && userId.length > 0);
}

export function classifyBlockedIssue(
  input: BlockedClassifierInput,
  now: Date,
  staleBlockerMs: number,
  selfOwnedWaitMs: number = SELF_OWNED_WAIT_MS,
): BlockedClassification {
  if (!input.assigneeAgentId || input.assigneeUserId) return { kind: "skip" };
  if (input.hasPendingWait || input.hasExecutionHold) return { kind: "skip" };
  // Un descrittore con owner (board, agente o utente) e' un'attesa dichiarata: non si tocca.
  // Eccezione: se l'owner e' lo stesso assegnatario nessun altro lo sveglia, quindi l'attesa
  // vale 24h dall'ingresso in `blocked` e poi il recupero lo risveglia (pochi giri, poi escalation).
  if (hasOwnerDescriptor(input.unblockDescriptor)) {
    const selfOwnedExpired =
      isSelfOwnedDescriptor(input.unblockDescriptor, input.assigneeAgentId) &&
      (!input.blockedSince || now.getTime() - input.blockedSince.getTime() >= selfOwnedWaitMs);
    if (!selfOwnedExpired) return { kind: "skip" };
  }

  if (input.blockers.length > 0 && input.blockers.every((b) => isClosed(b.status))) {
    return input.dependencyReady ? { kind: "blockers_resolved" } : { kind: "skip" };
  }

  const open = input.blockers
    .map((blocker, index) => ({ blocker, index }))
    .filter(({ blocker }) => !isClosed(blocker.status));

  if (open.length === 0) return { kind: "no_live_blocker" };

  const cutoff = now.getTime() - staleBlockerMs;
  const isHealthy = ({ blocker }: { blocker: BlockedClassifierBlocker }) =>
    blocker.status !== "backlog" &&
    Boolean(blocker.assigneeAgentId || blocker.assigneeUserId) &&
    blocker.updatedAt.getTime() >= cutoff;
  if (open.some(isHealthy)) return { kind: "skip" };
  // I bloccanti in backlog gia' seguiti dall'allarme dedicato non si ripetono qui.
  const uncovered = open.filter(({ blocker }) => !blocker.coveredByBacklogAlarm);
  if (uncovered.length === 0) return { kind: "skip" };
  return { kind: "blocker_stale", blockerIndex: uncovered[0]!.index };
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
  intervalMs?: number;
}

function chunks<T>(items: T[], size = CHUNK) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

let lastRunAt = 0;
/** Solo per i test: azzera l'orologio del passaggio. */
export function resetBlockedStaleRecoveryClock() {
  lastRunAt = 0;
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
  const intervalMs = opts.intervalMs ?? config.intervalMs;
  const staleBlockerMs = opts.staleBlockerMs ?? STALE_BLOCKER_MS;
  const now = opts.now ?? new Date();
  const result = {
    checked: 0,
    unblocked: 0,
    woken: 0,
    blockerStale: 0,
    escalated: 0,
    exhaustedSilenced: 0,
    throttled: 0,
    busySkipped: 0,
    pauseHoldSkipped: 0,
    limitSkipped: 0,
    wakeDeferred: 0,
    intervalSkipped: 0,
    failed: 0,
    issueIds: [] as string[],
  };
  if (!enabled) return result;
  if (lastRunAt && now.getTime() - lastRunAt < intervalMs) {
    result.intervalSkipped = 1;
    return result;
  }
  lastRunAt = now.getTime();

  const filters = [
    eq(issues.status, "blocked"),
    isNotNull(issues.assigneeAgentId),
    isNull(issues.assigneeUserId),
    isNull(issues.conversationAgentId),
    visibleIssueCondition(),
    // Agenti in pausa, terminati o in attesa di approvazione non si possono svegliare.
    notInArray(agents.status, NOT_INVOCABLE_AGENT_STATUSES),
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
      blockedTransitionAt: issues.blockedTransitionAt,
      reportsTo: agents.reportsTo,
    })
    .from(issues)
    .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, issues.companyId)))
    .where(and(...filters))
    .orderBy(sql`${issues.blockedTransitionAt} asc nulls first`, asc(issues.id))
    .limit(CANDIDATE_SCAN_LIMIT);
  result.checked = candidates.length;
  if (candidates.length === 0) return result;

  const ids = candidates.map((c) => c.id);
  const companyIds = [...new Set(candidates.map((c) => c.companyId))];
  const issuesSvc = issueService(db);

  // Marchi dei giri precedenti: throttle (emittedAt), tentativi (dall'ultimo blocco), esaurimento.
  const throttleCutoff = new Date(now.getTime() - throttleMs).toISOString();
  const marksByIssue = new Map<string, Date[]>();
  const exhaustedMarks = new Map<string, Date[]>();
  const throttled = new Set<string>();
  const commentedBlockers = new Set<string>();
  for (const part of chunks(ids)) {
    const rows = await db
      .select({
        entityId: activityLog.entityId,
        action: activityLog.action,
        createdAt: activityLog.createdAt,
        emittedAt: sql<string | null>`${activityLog.details} ->> 'emittedAt'`,
        blockerIssueId: sql<string | null>`${activityLog.details} ->> 'blockerIssueId'`,
      })
      .from(activityLog)
      .where(and(
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.action, [BLOCKED_STALE_RECOVERY_ACTION, BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION]),
        inArray(activityLog.entityId, part),
      ));
    for (const row of rows) {
      if (row.action === BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION) {
        const list = exhaustedMarks.get(row.entityId) ?? [];
        list.push(row.createdAt);
        exhaustedMarks.set(row.entityId, list);
        continue;
      }
      const list = marksByIssue.get(row.entityId) ?? [];
      list.push(row.createdAt);
      marksByIssue.set(row.entityId, list);
      if (row.emittedAt && row.emittedAt >= throttleCutoff) {
        throttled.add(row.entityId);
        if (row.blockerIssueId) commentedBlockers.add(row.blockerIssueId);
      }
    }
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
      .where(and(
        eq(issueRelations.type, "blocks"),
        inArray(issueRelations.companyId, companyIds),
        inArray(issueRelations.relatedIssueId, part),
        // Nessun filtro di visibilita': i bloccanti nascosti o di harness contano come in listDependencyReadiness.
      ))
      .orderBy(asc(issues.id));
    for (const row of rows) {
      const list = blockersByIssue.get(row.dependentId) ?? [];
      list.push(row);
      blockersByIssue.set(row.dependentId, list);
    }
  }

  // Bloccanti in backlog gia' coperti dall'allarme dedicato (stesso episodio).
  const alarmCovered = new Set<string>();
  for (const part of chunks(ids)) {
    const rows = await db
      .select({
        entityId: activityLog.entityId,
        blockerIssueId: sql<string | null>`${activityLog.details} ->> 'blockerIssueId'`,
      })
      .from(activityLog)
      .where(and(
        eq(activityLog.entityType, "issue"),
        eq(activityLog.action, BACKLOG_BLOCKER_ALARM_WAKE_QUEUED_ACTION),
        inArray(activityLog.entityId, part),
      ));
    for (const row of rows) if (row.blockerIssueId) alarmCovered.add(`${row.entityId}:${row.blockerIssueId}`);
  }
  for (const [dependentId, list] of blockersByIssue) {
    for (const b of list) b.coveredByBacklogAlarm = b.status === "backlog" && alarmCovered.has(`${dependentId}:${b.id}`);
  }

  const pendingWait = new Set<string>();
  const executionHold = new Set<string>();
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
    const holds = await db
      .select({ issueId: issueRecoveryActions.sourceIssueId })
      .from(issueRecoveryActions)
      .where(and(inArray(issueRecoveryActions.sourceIssueId, part), executionBlockerPredicate()));
    for (const row of holds) if (row.issueId) executionHold.add(row.issueId);
  }

  const readiness = new Map<string, boolean>();
  const byCompany = new Map<string, string[]>();
  for (const c of candidates) {
    const list = byCompany.get(c.companyId) ?? [];
    list.push(c.id);
    byCompany.set(c.companyId, list);
  }
  for (const [companyId, companyIdsOfCompany] of byCompany) {
    for (const part of chunks(companyIdsOfCompany)) {
      const map = await issuesSvc.listDependencyReadiness(companyId, part);
      for (const [issueId, r] of map) readiness.set(issueId, r.isDependencyReady);
    }
  }

  // Stato degli agenti dei bloccanti e dei responsabili (reportsTo): invocabili o no.
  const invocableAgents = new Set<string>();
  {
    const agentIds = new Set<string>();
    for (const list of blockersByIssue.values()) for (const b of list) if (b.assigneeAgentId) agentIds.add(b.assigneeAgentId);
    for (const c of candidates) if (c.reportsTo) agentIds.add(c.reportsTo);
    for (const part of chunks([...agentIds])) {
      const rows = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(inArray(agents.id, part), notInArray(agents.status, NOT_INVOCABLE_AGENT_STATUSES)));
      for (const row of rows) invocableAgents.add(row.id);
    }
  }

  const bucket = Math.floor(now.getTime() / throttleMs);
  const sendWake = async (
    agentId: string,
    reason: string,
    issueId: string,
    commentId: string | null,
    dependentIssueId: string,
    detail: Record<string, unknown>,
  ) => {
    try {
      const wake = await deps.enqueueWakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason,
        payload: { issueId, dependentIssueId, ...(commentId ? { commentId } : {}), ...detail },
        idempotencyKey: `blocked-stale-recovery:${reason}:${dependentIssueId}:${agentId}:${bucket}`,
        requestedByActorType: "system",
        requestedByActorId: ACTOR_ID,
        contextSnapshot: {
          issueId,
          taskId: issueId,
          wakeReason: reason,
          source: "blocked_stale_recovery",
          dependentIssueId,
          ...(commentId ? { commentId, wakeCommentId: commentId } : {}),
          ...detail,
        },
      });
      if (!wake) result.wakeDeferred += 1;
      return wake;
    } catch (err) {
      // Agente non invocabile, budget esaurito, ecc.: il giro e' gia' marcato, nessun ritentativo immediato.
      result.wakeDeferred += 1;
      logger.warn({ err, agentId, issueId }, "blocked stale recovery wake rejected");
      return null;
    }
  };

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
        hasExecutionHold: executionHold.has(candidate.id),
        dependencyReady: readiness.get(candidate.id) ?? blockers.length === 0,
        blockedSince: candidate.blockedTransitionAt,
        blockers,
      },
      now,
      staleBlockerMs,
    );
    if (verdict.kind === "skip") continue;

    const since = candidate.blockedTransitionAt?.getTime() ?? 0;
    const attempts = (marksByIssue.get(candidate.id) ?? []).filter((d) => d.getTime() >= since).length;
    if ((exhaustedMarks.get(candidate.id) ?? []).some((d) => d.getTime() >= since)) {
      result.exhaustedSilenced += 1;
      continue;
    }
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

      // Tetto ai tentativi: dopo due giri a vuoto si escala una volta sola e poi si tace.
      if (attempts >= BLOCKED_STALE_RECOVERY_MAX_ATTEMPTS) {
        await logActivity(db, {
          companyId: candidate.companyId,
          actorType: "system",
          actorId: ACTOR_ID,
          agentId,
          runId: opts.runId ?? null,
          action: BLOCKED_STALE_RECOVERY_EXHAUSTED_ACTION,
          entityType: "issue",
          entityId: candidate.id,
          details: { attempts, emittedAt: now.toISOString() },
        });
        const manager = candidate.reportsTo && invocableAgents.has(candidate.reportsTo) ? candidate.reportsTo : null;
        if (manager) {
          const comment = await issuesSvc.addComment(
            candidate.id,
            `Recupero esaurito: ${label} è in \`blocked\` e i richiami automatici non hanno prodotto nulla. Serve una decisione: sblocca, riassegna o chiudi il task.`,
            {},
            { authorType: "system" },
          );
          await sendWake(manager, BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON, candidate.id, comment.id, candidate.id, { escalation: true });
        }
        result.escalated += 1;
        result.issueIds.push(candidate.id);
        continue;
      }

      // Il marchio si scrive per primo: un errore a meta' non fa ripetere i commenti ogni giro.
      let blockerForMark: string | undefined;
      let blocker: (typeof blockers)[number] | null = null;
      if (verdict.kind === "blocker_stale") {
        blocker = blockers[verdict.blockerIndex]!;
        blockerForMark = blocker.id;
      }
      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: ACTOR_ID,
        agentId,
        runId: opts.runId ?? null,
        action: BLOCKED_STALE_RECOVERY_ACTION,
        entityType: "issue",
        entityId: candidate.id,
        details: {
          kind: verdict.kind,
          emittedAt: now.toISOString(),
          ...(blockerForMark ? { blockerIssueId: blockerForMark } : {}),
        },
      });

      if (verdict.kind === "blockers_resolved") {
        await issuesSvc.update(candidate.id, { status: "todo" });
        const comment = await issuesSvc.addComment(
          candidate.id,
          "Tutti i bloccanti di questo task sono chiusi (done o cancelled) ma il task era rimasto in `blocked`. Lo riporto a `todo`: riprendi il lavoro oppure, se serve altro, indica il nuovo bloccante.",
          {},
          { authorType: "system" },
        );
        result.unblocked += 1;
        await sendWake(agentId, BLOCKED_BLOCKERS_RESOLVED_WAKE_REASON, candidate.id, comment.id, candidate.id, {
          blockerIssueIds: blockers.map((b) => b.id),
        });
      } else if (verdict.kind === "no_live_blocker") {
        const comment = await issuesSvc.addComment(
          candidate.id,
          "Questo task è in `blocked` ma non ha nessun bloccante vivo né una richiesta pendente, quindi nessuno lo riprenderebbe. Decidi ora: crea il bloccante giusto (assegnato a un agente) oppure riprendi il lavoro portandolo in `todo` o `in_progress`.",
          {},
          { authorType: "system" },
        );
        const wake = await sendWake(agentId, BLOCKED_WITHOUT_LIVE_BLOCKER_WAKE_REASON, candidate.id, comment.id, candidate.id, {});
        if (wake) result.woken += 1;
      } else if (blocker) {
        const blockerLabel = blocker.identifier ?? blocker.id;
        const why =
          blocker.status === "backlog"
            ? "è in backlog"
            : !blocker.assigneeAgentId && !blocker.assigneeUserId
              ? "non ha nessuno assegnato"
              : `è fermo dal ${blocker.updatedAt.toISOString().slice(0, 10)}`;
        const blockerAgentOk = Boolean(
          blocker.assigneeAgentId && blocker.status !== "backlog" && invocableAgents.has(blocker.assigneeAgentId),
        );
        const alreadyCommented = commentedBlockers.has(blocker.id);
        let blockerCommentId: string | null = null;
        if (!alreadyCommented) {
          const c = await issuesSvc.addComment(
            blocker.id,
            `Questo task blocca ${label} da tempo e ${why}. Va ripreso, assegnato oppure sostituito, altrimenti ${label} resta fermo.`,
            {},
            { authorType: "system" },
          );
          blockerCommentId = c.id;
          commentedBlockers.add(blocker.id);
        }
        result.blockerStale += 1;
        if (blockerAgentOk && blockerCommentId) {
          await sendWake(blocker.assigneeAgentId!, BLOCKED_BLOCKER_STALE_WAKE_REASON, blocker.id, blockerCommentId, candidate.id, {
            blockerIssueId: blocker.id,
          });
        } else {
          const c = await issuesSvc.addComment(
            candidate.id,
            `Il bloccante ${blockerLabel} («${blocker.title}») ${why}. Decidi: rimuovi la relazione, sostituisci il bloccante con un task attivo o chiedi di riattivarlo.`,
            {},
            { authorType: "system" },
          );
          await sendWake(agentId, BLOCKED_BLOCKER_STALE_WAKE_REASON, candidate.id, c.id, candidate.id, {
            blockerIssueId: blocker.id,
          });
        }
      }
      result.issueIds.push(candidate.id);
    } catch (err) {
      result.failed += 1;
      logger.error({ err, issueId: candidate.id }, "blocked stale recovery failed");
    }
  }

  if (result.unblocked + result.woken + result.blockerStale + result.escalated > 0) {
    logger.warn({ ...result, issueIds: undefined }, "blocked stale recovery woke stuck blocked tasks");
  }
  return result;
}
