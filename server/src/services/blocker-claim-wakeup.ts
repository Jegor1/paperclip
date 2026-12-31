/**
 * AGE-12108 / AGE-12115: «chi dice che qualcosa manca va verificato prima di crederci».
 *
 * Quando un task passa a `blocked`, o riceve un commento che contiene parole di
 * blocco («manca», «non c'è», «credenziali», «impossibile», «missing», «not found»…),
 * lo Sbloccatore viene svegliato subito con un wake scoped su quel task, senza
 * aspettare il suo giro periodico. Al massimo un risveglio per task ogni 10 minuti;
 * mai sui commenti dello Sbloccatore stesso.
 */

export const BLOCKER_VERIFIER_DEFAULT_AGENT_ID = "bbb4ae45-26b6-48d2-ad9c-51cc096e0f45";
export const BLOCKER_CLAIM_WAKE_REASON = "issue_blocker_claim_check";
export const BLOCKER_CLAIM_WAKE_COOLDOWN_MS = 10 * 60_000;

const BLOCKER_CLAIM_PATTERN =
  /\b(?:manca|mancano|credenziali|impossibile|missing|not found)\b|non c['’]è/i;

const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export function resolveBlockerVerifierAgentId(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.PAPERCLIP_BLOCKER_VERIFIER_AGENT_ID;
  if (configured !== undefined) return configured.trim() || null; // "" disattiva
  return BLOCKER_VERIFIER_DEFAULT_AGENT_ID;
}

export function commentLooksLikeBlockerClaim(body: string | null | undefined): boolean {
  return typeof body === "string" && BLOCKER_CLAIM_PATTERN.test(body);
}

const lastWakeByIssue = new Map<string, { at: number; claimId: number }>();
let nextClaimId = 0;

export function resetBlockerClaimWakeThrottleForTests() {
  lastWakeByIssue.clear();
  nextClaimId = 0;
}

/** A failed enqueue must not suppress the next valid blocker claim. */
export function releaseBlockerVerifierWake(issueId: string, claimId: number): void {
  if (lastWakeByIssue.get(issueId)?.claimId === claimId) lastWakeByIssue.delete(issueId);
}

export type BlockerClaimWakeInput = {
  issueId: string;
  issueStatus: string;
  /** true se questa scrittura ha portato il task da un altro stato a `blocked`. */
  becameBlocked: boolean;
  commentBody?: string | null;
  commentId?: string | null;
  actorAgentId?: string | null;
  verifierAgentId?: string | null;
  now?: number;
};

/** Decide se svegliare lo Sbloccatore; se sì registra il risveglio (anti-doppioni). */
export function claimBlockerVerifierWake(input: BlockerClaimWakeInput): { agentId: string; trigger: "blocked" | "keyword"; claimId: number } | null {
  const verifier = input.verifierAgentId === undefined ? resolveBlockerVerifierAgentId() : input.verifierAgentId;
  if (!verifier) return null;
  if (input.actorAgentId && input.actorAgentId === verifier) return null;
  if (CLOSED_STATUSES.has(input.issueStatus)) return null;
  const keyword = commentLooksLikeBlockerClaim(input.commentBody);
  if (!input.becameBlocked && !keyword) return null;
  const now = input.now ?? Date.now();
  const last = lastWakeByIssue.get(input.issueId);
  if (last !== undefined && now - last.at < BLOCKER_CLAIM_WAKE_COOLDOWN_MS) return null;
  const claimId = ++nextClaimId;
  lastWakeByIssue.set(input.issueId, { at: now, claimId });
  if (lastWakeByIssue.size > 5000) {
    for (const [k, claim] of lastWakeByIssue) if (now - claim.at >= BLOCKER_CLAIM_WAKE_COOLDOWN_MS) lastWakeByIssue.delete(k);
  }
  return { agentId: verifier, trigger: input.becameBlocked ? "blocked" : "keyword", claimId };
}
