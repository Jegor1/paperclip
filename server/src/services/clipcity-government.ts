/** Pure, data-driven decisions for the city's government. The persistence/job layer supplies measured facts. */

export interface CouncilFact { ref: string; text: string }
export interface OpinionReference { ref: string; reason: string }
export interface CouncilDossier { subject: "Agent A"; facts: CouncilFact[] }
export interface CouncilOpinion {
  decision: "hire" | "fire" | "keep";
  confidence: number;
  for: OpinionReference[];
  against: OpinionReference[];
  missing: string[];
  reason: string;
}

/** A call is made for every active provider. The supreme judge is never the subject's provider. */
export function councilPanel(caseNumber: number, activeProviders: readonly string[], subjectProvider: string | null) {
  if (!Number.isSafeInteger(caseNumber) || caseNumber < 0) throw new RangeError("invalid case number");
  const providers = [...new Set(activeProviders.filter(Boolean))].sort();
  if (providers.length < 2) return { status: "suspended" as const, judges: [] as string[], supremeProvider: null };
  const eligible = providers.filter((p) => p !== subjectProvider);
  return { status: "open" as const, judges: providers, supremeProvider: eligible[caseNumber % eligible.length]! };
}

/** Whitelist the case material: names, identifiers and provider details never reach the model. */
export function buildCouncilDossier(input: { agentId: string; name: string; provider: string; facts: readonly CouncilFact[] }): CouncilDossier {
  const privateValues = [input.agentId, input.name, input.provider].filter(Boolean);
  const scrub = (text: string) => privateValues.reduce((value, secret) => value.replaceAll(secret, "Agent A"), text);
  return {
    subject: "Agent A",
    facts: input.facts.filter((fact) => /^F\d+$/.test(fact.ref)).map((fact) => ({ ref: fact.ref, text: scrub(fact.text) })),
  };
}

/** Reject malformed opinions; references that are not in the case are discarded. */
export function validateCouncilOpinion(raw: string, dossier: CouncilDossier): CouncilOpinion {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new TypeError("opinion must be an object");
  const v = value as Record<string, unknown>;
  if (v.decision !== "hire" && v.decision !== "fire" && v.decision !== "keep") throw new TypeError("invalid decision");
  if (typeof v.confidence !== "number" || !Number.isFinite(v.confidence) || v.confidence < 0 || v.confidence > 1) throw new TypeError("invalid confidence");
  if (typeof v.reason !== "string" || !v.reason.trim() || v.reason.length > 800) throw new TypeError("invalid reason");
  const valid = new Set(dossier.facts.map((fact) => fact.ref));
  const references = (field: unknown): OpinionReference[] => {
    if (!Array.isArray(field)) throw new TypeError("invalid fact list");
    return field.filter((item): item is OpinionReference => item && typeof item === "object" && typeof item.ref === "string" && valid.has(item.ref) && typeof item.reason === "string" && !!item.reason.trim())
      .map((item) => ({ ref: item.ref, reason: item.reason }));
  };
  if (!Array.isArray(v.missing) || !v.missing.every((item) => typeof item === "string")) throw new TypeError("invalid missing facts");
  return { decision: v.decision, confidence: v.confidence, for: references(v.for), against: references(v.against), missing: v.missing as string[], reason: v.reason };
}

export interface FireMetrics {
  tenureDays: number;
  performanceLastTwoMonths: readonly number[];
  points30Days: number;
  seriousFines60Days: number;
  reopened60Days: number;
  completed60Days: number;
  daysSinceKeep?: number | null;
}
export type FireReason = "performance" | "points" | "serious_fines" | "reopened";

/** Current facts are re-evaluated at the decision boundary; a stale case cannot fire anyone. */
export function evaluateFireTrigger(metrics: FireMetrics): { eligible: boolean; reasons: FireReason[] } {
  const reasons: FireReason[] = [];
  if (metrics.performanceLastTwoMonths.length >= 2 && metrics.performanceLastTwoMonths.slice(-2).every((p) => Number.isFinite(p) && p < 0.5)) reasons.push("performance");
  if (metrics.points30Days <= -10) reasons.push("points");
  if (metrics.seriousFines60Days >= 2) reasons.push("serious_fines");
  if (metrics.completed60Days >= 10 && metrics.reopened60Days / metrics.completed60Days >= 0.3) reasons.push("reopened");
  const cooldown = metrics.daysSinceKeep != null && metrics.daysSinceKeep < 30 && !reasons.includes("serious_fines");
  return { eligible: metrics.tenureDays >= 60 && reasons.length > 0 && !cooldown, reasons };
}

export interface HireMetrics {
  source: "scheduled" | "agent";
  openTasksPerAgentLastSevenDays: readonly number[];
  vacant: boolean;
  headcount: number;
}

export function evaluateHireTrigger(metrics: HireMetrics): { eligible: boolean; reason: "vacancy" | "workload" | null } {
  if (metrics.source !== "scheduled" || metrics.headcount >= 300) return { eligible: false, reason: null };
  if (metrics.vacant) return { eligible: true, reason: "vacancy" };
  const values = metrics.openTasksPerAgentLastSevenDays;
  if (values.length === 7 && values.every((n) => Number.isFinite(n) && n > 25)) return { eligible: true, reason: "workload" };
  return { eligible: false, reason: null };
}

export interface ProviderCandidate { id: string; performance: number; cost: number }
export interface HireInput {
  source: "scheduled" | "agent";
  role: string;
  companyId: string;
  contribution: string;
  profession: string;
  prompt: string;
  providers: readonly ProviderCandidate[];
  baseMonthlyCoins?: number;
}

export function prepareHire(input: HireInput) {
  if (input.source !== "scheduled") throw new Error("agent requests cannot hire");
  if (![input.role, input.companyId, input.contribution, input.profession, input.prompt].every((v) => v.trim())) throw new TypeError("three-part hire document and role are required");
  const provider = [...input.providers].filter((p) => p.id && Number.isFinite(p.performance) && Number.isFinite(p.cost)).sort((a, b) => b.performance - a.performance || a.cost - b.cost || a.id.localeCompare(b.id))[0];
  if (!provider) throw new Error("no active provider");
  return {
    caseDoc: { contribution: input.contribution, profession: input.profession, prompt: input.prompt },
    providerId: provider.id,
    promptVersion: { version: 1, content: input.prompt, reason: "council hire", author: "council" as const },
    bonusCoins: Math.round((input.baseMonthlyCoins ?? 0) * 0.5),
    notice: { kind: "hired" as const, companyId: input.companyId, role: input.role, reason: input.contribution },
  };
}

export interface FireInput {
  source: "scheduled" | "agent";
  balanceCoins: number;
  taskIds: readonly string[];
  managerId: string;
  replacementAgentId?: string;
  accountId?: string;
}

export function prepareFire(input: FireInput) {
  if (input.source !== "scheduled") throw new Error("agent requests cannot fire");
  if (!Number.isSafeInteger(input.balanceCoins)) throw new TypeError("balance must be an integer");
  if (input.replacementAgentId && !input.accountId) throw new TypeError("replacement requires an account");
  return {
    bankTransferCoins: input.replacementAgentId ? 0 : Math.max(0, input.balanceCoins),
    forgiveDebtCoins: input.replacementAgentId ? 0 : Math.max(0, -input.balanceCoins),
    reassignments: input.taskIds.map((taskId) => ({ taskId, assigneeAgentId: input.managerId })),
    accountTransfer: input.replacementAgentId ? { accountId: input.accountId!, newOwnerAgentId: input.replacementAgentId } : null,
  };
}
