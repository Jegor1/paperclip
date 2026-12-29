import type { Request } from "express";
import { unprocessable } from "../errors.js";
import type { Db } from "@paperclipai/db";
import { isClipcityProject } from "./clipcity-project.js";
import { agentHumanAssignmentError } from "./issue-agent-guards.js";

/**
 * Jegor is outside the city (spec 001, FR-033): an agent can assign or mention a board user only for the
 * reserved matters R1-R9. The declaration is the `Materia riservata: R<n>` marker at the start of the
 * description (written by `per-jegor --materia R<n>`); no marker, no assignment. Enforced in the API, not in prompts.
 * Applies only when CLIPCITY_JEGOR_USER_IDS is set, and only inside ClipCity projects.
 */
export const JEGOR_OUTSIDE_WORLD_CODE = "clipcity_jegor_outside_world";
export const USER_MENTION_RE = /\]\(user:\/\/[^)\s]+\)/;
const IMPEGNO_RE = /^\s*Impegno di Jegor\b/i;
const RESERVED_MATTER_RE = /^\s*Materia riservata:\s*R([1-9])\b/i;

/** Reserved matter number (1-9) declared at the start of `text`, or null. */
export function reservedMatterOf(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = RESERVED_MATTER_RE.exec(text);
  return match ? Number(match[1]) : null;
}

const USER_MENTION_ID_RE = /\]\(user:\/\/([^)\s]+)\)/g;

/** User ids protected by the guard (Jegor): env CLIPCITY_JEGOR_USER_IDS, comma-separated. Empty = guard off (no one is protected). */
export function jegorUserIds(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.CLIPCITY_JEGOR_USER_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
}

function isJegor(userId: string, ids: string[]): boolean {
  return ids.includes(userId);
}

export function mentionsBoardUser(text: unknown, ids: string[] = jegorUserIds()): boolean {
  if (typeof text !== "string") return false;
  for (const match of text.matchAll(USER_MENTION_ID_RE)) {
    if (isJegor(match[1], ids)) return true;
  }
  return false;
}

function reject(what: string): never {
  throw unprocessable(
    `Jegor is outside the city: ${what} is allowed only for the reserved matters R1-R9. Start the description with ` +
      "«Materia riservata: R<n>» (per-jegor --materia R<n>); otherwise the decision belongs to the agent or the level above.",
    { code: JEGOR_OUTSIDE_WORLD_CODE },
  );
}

/** La guardia si applica solo agli agenti, con Jegor configurato, dentro un progetto ClipCity. */
export async function jegorGuardApplies(db: Db, req: Request, companyId: string, projectId: unknown): Promise<boolean> {
  if (req.actor.type !== "agent" || jegorUserIds().length === 0) return false;
  return isClipcityProject(db, companyId, projectId);
}

/** An agent assigning a task to a board user: refused (422) unless the description declares R1-R9. */
export function assertAgentAssignmentToUserAllowed(
  req: Request,
  input: { assigneeUserId?: unknown; description?: unknown },
) {
  if (req.actor.type !== "agent" || !input.assigneeUserId) return;
  if (typeof input.assigneeUserId === "string" && !isJegor(input.assigneeUserId, jegorUserIds())) return;
  if (reservedMatterOf(input.description) !== null) return;
  // L'«Impegno di Jegor» scritto da un agente autorizzato (AGE-11038) resta valido anche qui.
  const description = typeof input.description === "string" ? input.description : "";
  if (IMPEGNO_RE.test(description) && agentHumanAssignmentError({ description, creatorAgentId: req.actor.agentId }) === null) return;
  reject("assigning a task to a board user");
}

/** An agent mentioning a board user in a comment: allowed only if the comment or the task declares R1-R9. */
export function assertAgentMentionAllowed(
  req: Request,
  input: { commentBody?: unknown; issueDescription?: unknown },
) {
  if (req.actor.type !== "agent" || !mentionsBoardUser(input.commentBody)) return;
  if (reservedMatterOf(input.commentBody) === null && reservedMatterOf(input.issueDescription) === null) {
    reject("mentioning a board user");
  }
}
