import type { RequestHandler } from "express";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";

/**
 * Scope di servizio `mailbox_gateway` (AGE-8899): la chiave del gateway caselle.
 * Autorizzazione positiva: ammette solo `GET /api/heartbeat-runs/:id` e `GET /api/agents/:id`
 * della stessa azienda della chiave; ogni altro metodo o percorso risponde 403.
 * Le due letture non passano dai gestori normali: rispondono qui con una vista minima,
 * così nessun altro campo (né altra variabile d'ambiente) può uscire.
 */
export const MAILBOX_GATEWAY_VISIBLE_ENV = ["AI_LOCALE_SOLO", "CLAUDE_CODE_EXECUTABLE"] as const;

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const RUN_PATH = new RegExp(`^/api/heartbeat-runs/(${UUID})$`);
const AGENT_PATH = new RegExp(`^/api/agents/(${UUID})$`);

function plainValue(binding: unknown): string | null {
  if (typeof binding === "string") return binding;
  if (
    binding && typeof binding === "object"
    && (binding as { type?: unknown }).type === "plain"
    && typeof (binding as { value?: unknown }).value === "string"
  ) {
    return (binding as { value: string }).value;
  }
  return null; // riferimenti a segreti e ogni altra forma restano fuori
}

export function mailboxGatewayAgentView(agent: {
  id: string;
  companyId: string;
  adapterType: string;
  adapterConfig: unknown;
}) {
  const config = agent.adapterConfig && typeof agent.adapterConfig === "object"
    ? (agent.adapterConfig as Record<string, unknown>)
    : {};
  const env = config.env && typeof config.env === "object" ? (config.env as Record<string, unknown>) : {};
  const visible: Record<string, { type: "plain"; value: string }> = {};
  for (const name of MAILBOX_GATEWAY_VISIBLE_ENV) {
    const value = Object.hasOwn(env, name) ? plainValue(env[name]) : null;
    if (value !== null) visible[name] = { type: "plain", value };
  }
  return {
    id: agent.id,
    companyId: agent.companyId,
    adapterType: agent.adapterType,
    adapterConfig: { env: visible },
  };
}

export function mailboxGatewayScopeGuard(db: Db): RequestHandler {
  return async (req, res, next) => {
    const actor = req.actor;
    if (actor?.type !== "agent" || actor.keyScope?.kind !== "mailbox_gateway") {
      next();
      return;
    }
    try {
      const path = req.originalUrl.split("?")[0] ?? "";
      const runMatch = req.method === "GET" ? RUN_PATH.exec(path) : null;
      const agentMatch = req.method === "GET" ? AGENT_PATH.exec(path) : null;
      if (!actor.companyId || (!runMatch && !agentMatch)) {
        res.status(403).json({ error: "Mailbox gateway key cannot use this route" });
        return;
      }
      if (runMatch) {
        const row = await db
          .select({
            id: heartbeatRuns.id,
            companyId: heartbeatRuns.companyId,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, runMatch[1]!.toLowerCase()), eq(heartbeatRuns.companyId, actor.companyId)))
          .then((rows) => rows[0] ?? null);
        if (!row) {
          res.status(404).json({ error: "Heartbeat run not found" });
          return;
        }
        res.json(row);
        return;
      }
      const agent = await db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          adapterType: agents.adapterType,
          adapterConfig: agents.adapterConfig,
        })
        .from(agents)
        .where(and(eq(agents.id, agentMatch![1]!.toLowerCase()), eq(agents.companyId, actor.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      res.json(mailboxGatewayAgentView(agent));
    } catch (error) {
      next(error);
    }
  };
}
