import { Router } from "express";
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import { projectToolContext } from "../services/project-tool-context.js";
import { callProjectTool, projectToolDefinitions } from "../services/project-tools.js";
import { callClipcityAgentTool, clipcityAgentToolDefinitions } from "../services/clipcity-agent-tools.js";
import { isClipcityProject } from "../services/clipcity-project.js";
import { assertCompanyAccess } from "./authz.js";
import { badRequest, forbidden } from "../errors.js";
import { mcpStructuredContent } from "./mcp-structured-content.js";
import { clipcityLawRole, clipcityLawSearch, seedClipcityLegalCorpus } from "../services/clipcity-law-repository.js";
import { createClipcityLegalEmbedder } from "../services/clipcity-law-embedding.js";
import { lawSearchToolDefinitions, runLawSearchTool } from "../services/clipcity-law-mcp.js";
import { settleClipcityLawSearch } from "../services/clipcity-law-payment.js";

/** Mounted after actor middleware; connection-scoped tokens cannot authenticate here. */
export function projectToolRoutes(db: Db, options: { embedLegal?: (text: string) => Promise<number[]> } = {}) {
  const router = Router();
  const embedLegal = options.embedLegal ?? createClipcityLegalEmbedder();
  const searchLaw = clipcityLawSearch(db, embedLegal);
  const settleLawSearch = settleClipcityLawSearch(db);
  router.post("/mcp/project-tools", async (req, res) => {
    const toolName = req.body?.params?.name;
    const cityTools = clipcityAgentToolDefinitions();
    const cityTool = cityTools.find((tool) => tool.name === toolName);
    const context = await projectToolContext(db, req.actor, toolName === "buy", "City purchase");
    assertCompanyAccess(req, context.run.companyId);
    const { id = null, method, params } = req.body;
    const send = (result: unknown) => res.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return send({ protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "paperclip-project-tools", version: "1" } });
    if (method === "notifications/initialized") return res.status(202).end();
    // Economia e ricerca legale esistono solo per i run su un progetto ClipCity.
    const inCity = await isClipcityProject(db, context.run.companyId, context.issue.projectId);
    const role = inCity ? await clipcityLawRole(db, context.run.companyId, context.run.agentId) : null;
    const definitions = [...projectToolDefinitions(context.issue.workMode, true),
      ...(inCity && context.issue.workMode === "standard" ? cityTools : []), ...lawSearchToolDefinitions(role)];
    if (method === "tools/list") return send({ tools: definitions });
    if (method !== "tools/call") return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    try {
      if (!definitions.some(tool => tool.name === params?.name)) throw forbidden("Tool is unavailable in this mode");
      if (cityTool) {
        if (cityTool.name === "buy" && (typeof id !== "string" && typeof id !== "number"))
          throw badRequest("A JSON-RPC call ID is required for a purchase");
        const result = await callClipcityAgentTool({ db, companyId: context.run.companyId, agentId: context.run.agentId },
          cityTool.name, params.arguments ?? {}, `${context.run.id}:${String(id)}:${String(params.arguments?.itemId ?? "")}`);
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], ...mcpStructuredContent(result) });
      }
      if (params.name === "law_search") {
        const result = await runLawSearchTool({
          role, companyId: context.run.companyId, agentId: context.run.agentId,
          requesterAgentId: context.issue.createdByAgentId,
          args: params.arguments ?? {},
          seed: (companyId) => seedClipcityLegalCorpus(db, companyId, embedLegal),
          search: searchLaw,
          settle: settleLawSearch,
        });
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], ...mcpStructuredContent(result) });
      }
      const apiUrl = process.env.PAPERCLIP_API_URL;
      if (!apiUrl) throw new Error("Paperclip API origin is unavailable");
      const result = await callProjectTool({
        name: params.name, arguments: params.arguments ?? {}, apiUrl,
        token: req.header("authorization")!.replace(/^Bearer\s+/i, ""),
        companyId: context.run.companyId, issueId: context.issue.id, agentId: context.run.agentId,
        conversation: Boolean(context.issue.conversationAgentId),
        companyPrefix: params.name === "list_projects" ? (await db.select({ issuePrefix: companies.issuePrefix }).from(companies)
          .where(eq(companies.id, context.run.companyId)))[0]?.issuePrefix : null,
      });
      return send({ content: [{ type: "text", text: JSON.stringify(result) }], ...mcpStructuredContent(result) });
    } catch (error) {
      return send({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Project tool failed" }] });
    }
  });
  return router;
}
