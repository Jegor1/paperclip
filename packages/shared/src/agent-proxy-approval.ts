import { z } from "zod";

/** A fixed server action; callers cannot supply environment keys or values. */
export const createAgentProxyApprovalSchema = z.object({
  companyId: z.string().uuid(),
  issueId: z.string().uuid(),
  agentId: z.string().uuid(),
  approverUserId: z.string().min(1).optional(),
}).strict();

export type AgentProxyApprovalStatus = {
  id: string;
  companyId: string;
  issueId: string;
  agentId: string;
  agentName: string;
  actionVersion: number;
  status: "pending" | "approved" | "revoked";
  configurationUnchanged: boolean;
  canApprove: boolean;
  createdAt: string;
  resolvedAt: string | null;
};
