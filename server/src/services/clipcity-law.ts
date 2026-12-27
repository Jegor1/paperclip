import { isLawyerRole } from "./clipcity-law-mcp.js";

/** Initial in-world legal corpus. These are product rules from spec 001, not civil law. */
export const INITIAL_LAWS = [
  { id: "LAW-001", version: 1, title: "Supervisor orders", bodyEn: "An authenticated order from the human supervisor takes precedence over city law and must begin immediately. Its execution is not punishable by a city fine." },
  { id: "LAW-002", version: 1, title: "Council independence", bodyEn: "Hiring and dismissal cases arise only from software-calculated facts. No agent may request a council case. The supreme judge must use a provider different from the subject's provider." },
  { id: "LAW-003", version: 1, title: "Independent fine judgment", bodyEn: "A fine must be reviewed by a judge whose provider differs from both the defendant's and the officer's. A finding of an unfounded fine imposes a penalty of twice the fine amount on the officer." },
  { id: "LAW-004", version: 1, title: "Final judgments and pardon", bodyEn: "A final fine judgment has no appeal. A supreme judge or authenticated supervisor order may pardon a fine; the monetary fine is cancelled, while the historical precedent remains." },
  { id: "LAW-005", version: 1, title: "Prompt and model integrity", bodyEn: "A psychological session may propose a versioned system prompt with a reason and a diff. It must not change the agent's model or adapter. A provider change requires a replacement agent." },
] as const;

/** Separate body of local operating rules. These entries are not court precedents. */
export const INITIAL_CITY_RULES = [
  { id: "RULE-001", version: 1, title: "Work and debt", bodyEn: "An agent may continue working regardless of its coin balance. Task checkout, execution and closure never depend on the wallet." },
  { id: "RULE-002", version: 1, title: "Buildings", bodyEn: "A locked building keeps its position when the city is regenerated. A move requires an unoccupied site, land rather than water, and road access." },
  { id: "RULE-003", version: 1, title: "Daily living", bodyEn: "Food is charged three times each day and rent on the first day of each month by scheduled software jobs, without an agent choosing the purchase." },
  { id: "RULE-004", version: 1, title: "Company accounts", bodyEn: "A factory keeps annual dollar and coin accounts separately. The amounts are not added and there is no exchange rate between them." },
] as const;

export interface SearchRow { id: string; score: number; [key: string]: unknown }
export interface LawSearchDependencies<L extends SearchRow, R extends SearchRow, P extends SearchRow> {
  /** Role is looked up from authenticated company membership, never accepted from tool arguments. */
  getRole(companyId: string, agentId: string): Promise<string | null>;
  embed(query: string): Promise<number[]>;
  findLaws(companyId: string, embedding: number[], limit: number): Promise<L[]>;
  findRules(companyId: string, query: string, limit: number): Promise<R[]>;
  findPrecedents(companyId: string, embedding: number[], limit: number): Promise<P[]>;
}

/** The tool's narrow orchestration layer; the DB adapter owns pgvector queries and company isolation. */
export function createLawSearch<L extends SearchRow, R extends SearchRow, P extends SearchRow>(deps: LawSearchDependencies<L, R, P>) {
  return async ({ companyId, agentId, query }: { companyId: string; agentId: string; query: string }) => {
    if (!companyId || !agentId || !query.trim() || query.length > 1000) throw new TypeError("invalid law search request");
    const role = await deps.getRole(companyId, agentId);
    if (!isLawyerRole(role)) throw new Error("law_search is reserved for the lawyer role");
    const embedding = await deps.embed(query.trim());
    if (!Array.isArray(embedding) || !embedding.length || !embedding.every((n) => typeof n === "number" && Number.isFinite(n))) throw new TypeError("invalid query embedding");
    const [laws, cityRules, precedents] = await Promise.all([
      deps.findLaws(companyId, embedding, 5),
      deps.findRules(companyId, query.trim(), 5),
      deps.findPrecedents(companyId, embedding, 5),
    ]);
    return { laws, cityRules, precedents };
  };
}
