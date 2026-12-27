import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agents, type Db } from "@paperclipai/db";
import { clipcityEconomyService } from "./clipcity-economy.js";

type Binding = { db: Db; companyId: string; agentId: string };
type Economy = ReturnType<typeof clipcityEconomyService>;

const empty = z.object({}).strict();
const shop = z.object({ shopId: z.string().uuid() }).strict();
const item = z.object({ itemId: z.string().uuid() }).strict();

/** Identity comes from a live authenticated run, never from tool parameters. */
export function clipcityAgentToolDefinitions() {
  return [
    { name: "statement", description: "Read your own bank card statement for the last 30 days.", inputSchema: z.toJSONSchema(empty) },
    { name: "shop_list", description: "List this city's shops and what each shop sells.", inputSchema: z.toJSONSchema(empty) },
    { name: "shop_items", description: "List items sold by one shop in your city.", inputSchema: z.toJSONSchema(shop) },
    { name: "owned_items", description: "List the items you already own.", inputSchema: z.toJSONSchema(empty) },
    { name: "buy", description: "Buy an item with your own city bank account.", inputSchema: z.toJSONSchema(item) },
  ] as const;
}

export function callClipcityAgentTool(binding: Binding, name: "statement", args: unknown, callId?: string): ReturnType<Economy["statement"]>;
export function callClipcityAgentTool(binding: Binding, name: "shop_list", args: unknown, callId?: string): ReturnType<Economy["shopList"]>;
export function callClipcityAgentTool(binding: Binding, name: "shop_items", args: unknown, callId?: string): ReturnType<Economy["shopItems"]>;
export function callClipcityAgentTool(binding: Binding, name: "owned_items", args: unknown, callId?: string): ReturnType<Economy["ownedItems"]>;
export function callClipcityAgentTool(binding: Binding, name: "buy", args: unknown, callId: string): ReturnType<Economy["buy"]>;
export function callClipcityAgentTool(binding: Binding, name: "statement" | "shop_list" | "shop_items" | "owned_items" | "buy", args: unknown, callId?: string): Promise<unknown>;
export async function callClipcityAgentTool(binding: Binding, name: string, args: unknown, callId?: string): Promise<unknown> {
  const [agent] = await binding.db.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.companyId, binding.companyId), eq(agents.id, binding.agentId))).limit(1);
  if (!agent) throw new Error("Agent is not in this company");
  const economy = clipcityEconomyService(binding.db);
  switch (name) {
    case "statement": empty.parse(args); return economy.statement(binding.companyId, binding.agentId);
    case "shop_list": empty.parse(args); return economy.shopList(binding.companyId);
    case "shop_items": return economy.shopItems(binding.companyId, shop.parse(args).shopId);
    case "owned_items": empty.parse(args); return economy.ownedItems(binding.companyId, binding.agentId);
    case "buy": {
      const { itemId } = item.parse(args);
      if (!callId || callId.length > 200) throw new Error("A stable tool call ID is required for a purchase");
      return economy.buy(binding.companyId, binding.agentId, itemId, callId);
    }
    default: throw new Error("Unknown city economy tool");
  }
}
