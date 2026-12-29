import { and, eq, inArray, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  agents,
  approvals,
  companyMemberships,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { activeIssueInteractionCondition } from "./issue-question-context.js";

/**
 * A `blocked` task must keep a way out (AGE-8414). Without one nobody is ever
 * woken and the task stays parked forever. Accepted paths:
 * 1. an unresolved `blocks` relation (blocker not done/cancelled);
 * 2. a pending active interaction or a pending linked approval;
 * 3. a structured `unblockDescriptor`: an owner and a concrete action. The
 *    owner must exist: an agent of the same company, an active member of the
 *    company, or the board. A ghost owner can never unblock anything.
 */

export const BLOCKED_WITHOUT_PATH_CODE = "blocked_without_path";

export const BLOCKED_WITHOUT_PATH_MESSAGE =
  "A task can stay blocked only with a way out, otherwise nobody is ever woken. Provide one of: " +
  "(1) blockedByIssueIds with at least one open blocker task; " +
  "(2) a pending interaction or approval on this task; " +
  "(3) unblockDescriptor { owner: {agentId}|{userId}|\"board\", action } where the owner is an agent of this company, " +
  "an active member of this company or the board, and action says concretely " +
  "who must do what (at least 20 characters; vague text like \"in attesa\", \"waiting\", \"tbd\" is not accepted). " +
  "If nothing is actually blocking, use todo or in_progress instead.";

const CLOSED_STATUSES = ["done", "cancelled"] as const;
const MIN_ACTION_LENGTH = 20;
const MIN_MEANINGFUL_WORDS = 2;
/** Filler that does not say who must do what. */
const VAGUE_WORDS = new Set([
  "in", "attesa", "di", "del", "della", "dei", "da", "per", "la", "il", "lo", "le", "gli", "un", "una", "e", "a",
  "bloccato", "bloccata", "blocco", "fermo", "ferma", "sblocco", "risposta", "riscontro", "conferma", "ok",
  "aspettare", "attendere", "aspetto", "vedi", "sopra", "sotto", "tbd", "todo", "boh", "na", "n/a", "nessuno",
  "waiting", "wait", "for", "on", "the", "blocked", "blocker", "pending", "response", "reply", "feedback",
  "see", "above", "below", "unknown", "something", "someone",
]);

export function isStructuredUnblockDescriptor(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { owner, action } = value as { owner?: unknown; action?: unknown };
  const ownerOk =
    owner === "board" ||
    (typeof owner === "object" && owner !== null && (
      (typeof (owner as { agentId?: unknown }).agentId === "string" && (owner as { agentId: string }).agentId.trim().length > 0) ||
      (typeof (owner as { userId?: unknown }).userId === "string" && (owner as { userId: string }).userId.trim().length > 0)
    ));
  if (!ownerOk || typeof action !== "string") return false;
  const text = action.trim();
  if (text.length < MIN_ACTION_LENGTH) return false;
  const meaningful = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}/]+/u)
    .filter((word) => word.length > 2 && !VAGUE_WORDS.has(word));
  return meaningful.length >= MIN_MEANINGFUL_WORDS;
}

/** True when the descriptor owner can actually act on this company's task. */
export async function unblockOwnerExists(dbOrTx: Db, companyId: string, descriptor: unknown): Promise<boolean> {
  const owner = (descriptor as { owner?: unknown } | null)?.owner;
  if (owner === "board") return true;
  if (!owner || typeof owner !== "object") return false;
  const agentId = (owner as { agentId?: unknown }).agentId;
  if (typeof agentId === "string" && agentId.trim()) {
    if (!UUID_RE.test(agentId)) return false;
    const rows = await dbOrTx
      .select({ id: agents.id })
      .from(agents)
      .where(and(
        eq(agents.id, agentId),
        eq(agents.companyId, companyId),
        notInArray(agents.status, ["terminated", "pending_approval"]),
      ))
      .limit(1);
    return rows.length > 0;
  }
  const userId = (owner as { userId?: unknown }).userId;
  if (typeof userId === "string" && userId.trim()) {
    const rows = await dbOrTx
      .select({ id: companyMemberships.id })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }
  return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BlockedPathKind = "blocker" | "interaction" | "approval" | "descriptor" | "recovery_action";

/**
 * Returns the first valid path that keeps `issueId` legitimately blocked, or
 * null. `unblockDescriptor` is the value the row will hold after the write.
 * `includeRecoveryAction` also accepts an active/escalated recovery action
 * (board-owned system escalation); used by the orphan repair only.
 */
export async function findBlockedPath(
  dbOrTx: Db,
  input: {
    companyId: string;
    issueId: string;
    unblockDescriptor: unknown;
    includeRecoveryAction?: boolean;
  },
): Promise<BlockedPathKind | null> {
  if (
    isStructuredUnblockDescriptor(input.unblockDescriptor) &&
    (await unblockOwnerExists(dbOrTx, input.companyId, input.unblockDescriptor))
  ) {
    return "descriptor";
  }
  const blocker = alias(issues, "blocked_path_blocker");
  const openBlocker = await dbOrTx
    .select({ id: blocker.id })
    .from(issueRelations)
    .innerJoin(blocker, eq(blocker.id, issueRelations.issueId))
    .where(
      and(
        eq(issueRelations.companyId, input.companyId),
        eq(issueRelations.relatedIssueId, input.issueId),
        eq(issueRelations.type, "blocks"),
        notInArray(blocker.status, [...CLOSED_STATUSES]),
      ),
    )
    .limit(1);
  if (openBlocker.length > 0) return "blocker";
  const interaction = await dbOrTx
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, input.companyId),
        eq(issueThreadInteractions.issueId, input.issueId),
        eq(issueThreadInteractions.status, "pending"),
        activeIssueInteractionCondition(),
      ),
    )
    .limit(1);
  if (interaction.length > 0) return "interaction";
  const approval = await dbOrTx
    .select({ id: approvals.id })
    .from(issueApprovals)
    .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
    .where(
      and(
        eq(issueApprovals.companyId, input.companyId),
        eq(issueApprovals.issueId, input.issueId),
        eq(approvals.status, "pending"),
      ),
    )
    .limit(1);
  if (approval.length > 0) return "approval";
  if (input.includeRecoveryAction) {
    const recovery = await dbOrTx
      .select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, input.companyId),
          eq(issueRecoveryActions.sourceIssueId, input.issueId),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        ),
      )
      .limit(1);
    if (recovery.length > 0) return "recovery_action";
  }
  return null;
}

export async function assertBlockedHasPath(
  dbOrTx: Db,
  input: { companyId: string; issueId: string; unblockDescriptor: unknown },
) {
  const path = await findBlockedPath(dbOrTx, input);
  if (!path) {
    throw unprocessable(BLOCKED_WITHOUT_PATH_MESSAGE, {
      code: BLOCKED_WITHOUT_PATH_CODE,
      issueId: input.issueId,
    });
  }
  return path;
}
