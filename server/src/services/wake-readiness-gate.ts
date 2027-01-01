/**
 * AGE-13317: «deve essere svegliato quando il task è pronto per lui».
 *
 * Controllo unico all'accodamento di un risveglio: se non c'è niente che
 * l'agente possa fare sul task non si crea nessun run (e nessuna riga), si
 * conta e basta. Tre regole:
 *  1. task chiuso, fermo per lavoro senza persone, o in attesa di qualcun altro
 *     (interazione o approvazione pendente): niente risveglio;
 *  2. al massimo N run senza progresso in 24 ore per coppia agente-task, poi una
 *     sola segnalazione sul task per la Direzione;
 *  3. «blocchi risolti» una volta per stato dei blocchi; «terminale senza run»
 *     una volta per agente e task ogni 24 ore.
 * I blocchi ancora aperti li gestisce già l'ammissione (issue_dependencies_blocked).
 */
import { and, eq, gt, sql } from "drizzle-orm";
import {
  activityLog, agentWakeupRequests, approvals, heartbeatRuns, issueApprovals, issueComments, issueRelations,
  issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { DEFAULT_MAX_NO_PROGRESS_RUNS_PER_DAY } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { runsWithoutProgress } from "./agent-issue-progress.js";
import { isConversation } from "../lib/conversation-wake-policy.js";
import { ISSUE_BLOCKERS_RESOLVED_WAKE_REASON } from "./issue-dependency-wakeups.js";
import { issueService } from "./issues.js";
import { systemNoticePresentation } from "./recovery/notice-format.js";
import { TERMINAL_BLOCKER_WAKE_REASON } from "./recovery/terminal-blocker-wake.js";
import { LIMIT_REACHED_ACTION, readUnattendedWork } from "./recovery/unattended-work-limit.js";

export const NO_PROGRESS_LIMIT_ACTION = "issue.no_progress_limit_reached";
const DAY_MS = 24 * 60 * 60_000;

/** Decisioni prese da qualcuno: valgono come progresso, passano sempre. */
const DECISION_REASONS = new Set([
  "approval_approved", "approval_cancelled", "approval_rejected", "approval_revision_requested",
  "issue_interaction_resolved", "interaction_resolved", "issue_question_dismissed",
]);
/** Passano i controlli di prontezza, ma contano nel limite senza progresso. */
const ASSIGNMENT_REASONS = new Set([
  "issue_assigned", "issue_checked_out", "issue_reopened", "issue_reopened_via_comment",
  "issue_commented", "issue_comment_mentioned", "issue_tree_resumed", "issue_tree_restored",
]);
/** Servono a sciogliere un'attesa: non si fermano perché il task aspetta, solo per il limite. */
const RESOLVE_BLOCK_REASONS = new Set([
  "issue_blocker_stalled", "issue_blocker_cancelled", "blocked_without_live_blocker",
  "issue_unblock_requested", "issue_blocker_claim_check", "issue_monitor_due",
]);

export type WakeGateDropRule =
  | "task_closed" | "waiting_on_others" | "unattended_stop" | "no_progress_limit"
  | "blockers_still_open" | "blockers_state_already_woken" | "terminal_blocker_already_woken";

const dropCounts = new Map<string, number>();
export const wakeGateDropCount = (companyId: string, agentId: string, issueId: string, rule: WakeGateDropRule) =>
  dropCounts.get(`${companyId}:${agentId}:${issueId}:${rule}`) ?? 0;

function countDrop(input: WakeGateInput, rule: WakeGateDropRule) {
  const key = `${input.companyId}:${input.agentId}:${input.issueId}:${rule}`;
  const count = (dropCounts.get(key) ?? 0) + 1;
  if (dropCounts.size > 20_000) dropCounts.clear();
  dropCounts.set(key, count);
  if (count === 1 || count % 100 === 0) {
    logger.info({ event: "wake_gate.dropped", rule, count, companyId: input.companyId, agentId: input.agentId,
      issueId: input.issueId, reason: input.reason }, "wake not queued: the task is not ready for this agent");
  }
}

export type WakeGateInput = {
  companyId: string;
  agentId: string;
  issueId: string;
  reason: string | null;
  wakeCommentId: string | null;
  idempotencyKey: string | null;
  /** Risposta a un'interazione (contesto di continuazione). */
  interactionContinuation: boolean;
  maxNoProgressRuns: () => Promise<number | undefined>;
  now?: Date;
};

export type WakeGateResult = { drop: WakeGateDropRule | null; statusVersion: number | null };

export async function evaluateWakeGate(db: Db, input: WakeGateInput): Promise<WakeGateResult> {
  const { companyId, agentId, issueId } = input;
  const [issue] = await db.select({
    id: issues.id, status: issues.status, statusVersion: issues.statusVersion,
    conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
  }).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
  // Le conversazioni hanno il loro ciclo di vita; un task inesistente lo rifiuta l'ammissione.
  if (!issue || isConversation(issue)) return { drop: null, statusVersion: null };
  const pass = { drop: null, statusVersion: issue.statusVersion };
  const drop = (rule: WakeGateDropRule) => {
    countDrop(input, rule);
    return { drop: rule, statusVersion: issue.statusVersion };
  };
  const reason = input.reason ?? "";
  if (input.interactionContinuation || DECISION_REASONS.has(reason)) return pass;
  if (input.wakeCommentId) {
    const [comment] = await db.select({ agentId: issueComments.authorAgentId, type: issueComments.authorType })
      .from(issueComments).where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
        sql`${issueComments.id}::text = ${input.wakeCommentId}`));
    if (comment && comment.type !== "system" && comment.agentId !== agentId) return pass;
  }

  const assignment = ASSIGNMENT_REASONS.has(reason);
  if (!assignment) {
    if (issue.status === "done" || issue.status === "cancelled") return drop("task_closed");
    // Un task riaperto dopo lo stop passa: la presa in carico lo rimette in blocked.
    if (issue.status !== "todo" && issue.status !== "in_progress"
      && await stoppedForUnattendedWork(db, companyId, issueId)) return drop("unattended_stop");
    if (!RESOLVE_BLOCK_REASONS.has(reason) && await waitsOnSomeoneElse(db, companyId, issueId, agentId)) {
      return drop("waiting_on_others");
    }
  }

  const now = input.now ?? new Date();
  if (reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON) {
    if (await hasOpenBlockers(db, companyId, issueId)) return drop("blockers_still_open");
    if (input.idempotencyKey?.startsWith(`${ISSUE_BLOCKERS_RESOLVED_WAKE_REASON}:state:`)
      && await handledWake(db, companyId, agentId, eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey))) {
      return drop("blockers_state_already_woken");
    }
  }
  if (reason === TERMINAL_BLOCKER_WAKE_REASON && await handledWake(db, companyId, agentId, and(
    eq(agentWakeupRequests.reason, TERMINAL_BLOCKER_WAKE_REASON),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    gt(agentWakeupRequests.requestedAt, new Date(now.getTime() - DAY_MS)),
  ))) return drop("terminal_blocker_already_woken");

  if (await noProgressLimitReached(db, input, issue.statusVersion, now)) return drop("no_progress_limit");
  return pass;
}

/**
 * Un risveglio già accodato con un run che non è fallito è stato gestito: anche
 * uno annullato alla presa in carico, altrimenti lo si riaccoda all'infinito.
 */
async function handledWake(db: Db, companyId: string, agentId: string, condition: ReturnType<typeof and>) {
  const rows = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, agentWakeupRequests.runId), eq(heartbeatRuns.companyId, companyId)))
    .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId), condition,
      sql`${heartbeatRuns.status} not in ('failed', 'timed_out')`))
    .limit(1);
  return rows.length > 0;
}

async function hasOpenBlockers(db: Db, companyId: string, issueId: string) {
  const rows = await db.select({ id: issueRelations.id }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, issueId),
      eq(issueRelations.type, "blocks"), sql`${issues.status} not in ('done', 'cancelled')`))
    .limit(1);
  return rows.length > 0;
}

async function stoppedForUnattendedWork(db: Db, companyId: string, issueId: string) {
  const [stop] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
    eq(activityLog.action, LIMIT_REACHED_ACTION))).limit(1);
  if (!stop) return false;
  // Stessa lettura della presa in carico: una persona che interviene riapre il conto.
  const work = await readUnattendedWork(db, { companyId, issueId, runId: "00000000-0000-0000-0000-000000000000" });
  return Boolean(work.stoppedBy);
}

async function waitsOnSomeoneElse(db: Db, companyId: string, issueId: string, agentId: string) {
  const interactions = await db.select({ addressee: issueThreadInteractions.addresseeAgentId })
    .from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.status, "pending"),
      sql`${issueThreadInteractions.continuationPolicy} in ('wake_assignee', 'wake_assignee_on_accept')`));
  if (interactions.some((row) => row.addressee !== agentId)) return true;
  const pendingApprovals = await db.select({ id: approvals.id }).from(issueApprovals)
    .innerJoin(approvals, and(eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, issueApprovals.companyId)))
    .where(and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.issueId, issueId), eq(approvals.status, "pending")))
    .limit(1);
  return pendingApprovals.length > 0;
}

async function noProgressLimitReached(db: Db, input: WakeGateInput, statusVersion: number, now: Date) {
  const { companyId, agentId, issueId } = input;
  const result = await runsWithoutProgress(db, { companyId, agentId, issueId, statusVersion },
    new Date(now.getTime() - DAY_MS),
    async () => (await input.maxNoProgressRuns()) ?? DEFAULT_MAX_NO_PROGRESS_RUNS_PER_DAY);
  if (!result.reached) return false;
  await escalateOnce(db, input, result.since, result.runs);
  return true;
}

async function escalateOnce(db: Db, input: WakeGateInput, since: Date, runs: number) {
  const { companyId, agentId, issueId } = input;
  const publications: ActivityPublication[] = [];
  await db.transaction(async (tx) => {
    await tx.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
    const [already] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      eq(activityLog.action, NO_PROGRESS_LIMIT_ACTION), eq(activityLog.agentId, agentId), gt(activityLog.createdAt, since),
    )).limit(1);
    if (already) return;
    await issueService(tx as unknown as Db).addComment(issueId,
      `Per la Direzione: l'agente è stato avviato ${runs} volte nelle ultime 24 ore su questo task senza nessun progresso. `
        + "Paperclip non lo sveglia più finché qualcosa non cambia (stato, blocchi, commento o documento di un altro).",
      {}, { authorType: "system", presentation: systemNoticePresentation({ tone: "danger", title: "Nessun progresso: serve la Direzione" }) }, tx);
    await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "wake-readiness-gate", agentId,
      action: NO_PROGRESS_LIMIT_ACTION, entityType: "issue", entityId: issueId,
      details: { runs, windowHours: 24, escalateTo: "direzione", wakeReason: input.reason } }, publications);
  });
  for (const publication of publications) publishActivity(publication);
}
