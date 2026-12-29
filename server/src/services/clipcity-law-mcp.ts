export const LAW_SEARCH_TOOL = {
  name: "law_search",
  description: "Search versioned city laws, local rules, and final court precedents in separate corpora.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { query: { type: "string", minLength: 1, maxLength: 1000 } },
    required: ["query"],
  },
} as const;

export function isLawyerRole(role: string | null): boolean {
  return role !== null && /^(lawyer|attorney|counsel)$/i.test(role.trim());
}

export function lawSearchToolDefinitions(role: string | null, workMode: string) {
  return isLawyerRole(role) && ["standard", "skill_test"].includes(workMode) ? [LAW_SEARCH_TOOL] : [];
}

export async function runLawSearchTool<T>(input: {
  role: string | null;
  companyId: string;
  agentId: string;
  requesterAgentId: string | null;
  args: unknown;
  seed: (companyId: string) => Promise<void>;
  search: (params: { companyId: string; agentId: string; query: string }) => Promise<T>;
  settle: (params: { companyId: string; lawyerAgentId: string; requesterAgentId: string; query: string }) => Promise<void>;
}): Promise<T> {
  if (!isLawyerRole(input.role)) throw new Error("law_search is reserved for the lawyer role");
  if (!input.requesterAgentId || input.requesterAgentId === input.agentId) throw new Error("law_search requires a distinct task requester");
  const args = input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args as Record<string, unknown> : {};
  if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 1000 || Object.keys(args).some((key) => key !== "query")) {
    throw new TypeError("invalid law search request");
  }
  await input.seed(input.companyId);
  const query = args.query.trim();
  const result = await input.search({ companyId: input.companyId, agentId: input.agentId, query });
  await input.settle({ companyId: input.companyId, lawyerAgentId: input.agentId, requesterAgentId: input.requesterAgentId, query });
  return result;
}
