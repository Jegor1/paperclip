import type { Agent } from "@paperclipai/shared";
import { agentDisplayAdapterType, getAdapterLabel } from "../adapters/adapter-display-registry";

/** Provider label for an agent: "AI LOCALE" when metadata.aiProvider is "locale", else the display adapter label. */
export function getAgentProviderLabel(
  agent: Pick<Agent, "adapterType" | "metadata"> & { adapterConfig?: Record<string, unknown> | null; pauseReason?: unknown },
): string {
  const provider = (agent.metadata as Record<string, unknown> | null | undefined)?.aiProvider;
  if (typeof provider === "string" && provider.trim().toLowerCase() === "locale") return "AI LOCALE";
  return getAdapterLabel(agentDisplayAdapterType({ ...agent, adapterConfig: agent.adapterConfig ?? {} }));
}
