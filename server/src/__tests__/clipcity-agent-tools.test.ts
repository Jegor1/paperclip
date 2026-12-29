import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, clipcityItems, clipcityPayGrades, clipcityShops, companies, createDb,
  startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { clipcityEconomyService } from "../services/clipcity-economy.js";
import { callClipcityAgentTool, clipcityAgentToolDefinitions } from "../services/clipcity-agent-tools.js";

describe("FR-041/FR-043 agent shopping tools", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const foreignCompanyId = randomUUID();
  let agentId: string;
  let otherAgentId: string;
  let shopId: string;
  let itemId: string;
  let foreignShopId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-tools-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Tools city", issuePrefix: "TCT" },
      { id: foreignCompanyId, name: "Foreign city", issuePrefix: "FCT" },
    ]);
    const [agent, other] = await db.insert(agents).values([
      { companyId, name: "Buyer", role: "developer" },
      { companyId, name: "Other buyer", role: "developer" },
    ]).returning({ id: agents.id });
    agentId = agent!.id; otherAgentId = other!.id;
    await db.insert(clipcityPayGrades).values({ companyId, role: "developer", class: "specialist", ralEur: 36_000, monthlyCoins: 3_000 });
    const [shop] = await db.insert(clipcityShops).values({ companyId, name: "Furniture", kind: "home" }).returning();
    const [foreignShop] = await db.insert(clipcityShops).values({ companyId: foreignCompanyId, name: "Foreign", kind: "home" }).returning();
    shopId = shop!.id; foreignShopId = foreignShop!.id;
    const [item] = await db.insert(clipcityItems).values({ companyId, shopId, name: "Chair", priceCoins: 200 }).returning();
    itemId = item!.id;
    await clipcityEconomyService(db).entryBonus(companyId, agentId, "tools-hire");
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  it("FR-043 offers statement, shop_list, shop_items, owned_items and buy without caller-controlled identity", () => {
    expect(clipcityAgentToolDefinitions().map((tool) => tool.name)).toEqual([
      "statement", "shop_list", "shop_items", "owned_items", "buy",
    ]);
    expect(clipcityAgentToolDefinitions().every((tool) =>
      !JSON.stringify(tool.inputSchema).includes("agentId") && !JSON.stringify(tool.inputSchema).includes("companyId"))).toBe(true);
  });

  it("FR-043 scopes every shop lookup to the authenticated company and agent", async () => {
    const binding = { db, companyId, agentId };
    expect(await callClipcityAgentTool(binding, "shop_list", {})).toEqual([
      expect.objectContaining({ id: shopId, sells: ["Chair"] }),
    ]);
    expect(await callClipcityAgentTool(binding, "shop_items", { shopId })).toEqual([expect.objectContaining({ id: itemId })]);
    await expect(callClipcityAgentTool(binding, "shop_items", { shopId: foreignShopId })).rejects.toThrow();
    await expect(callClipcityAgentTool({ ...binding, companyId: foreignCompanyId }, "shop_list", {})).rejects.toThrow();
    await expect(callClipcityAgentTool(binding, "shop_list", { agentId: otherAgentId })).rejects.toThrow();
  });

  it("FR-041/FR-043 buys once for the bound agent, then exposes only their statement and owned items", async () => {
    const binding = { db, companyId, agentId };
    expect(await callClipcityAgentTool(binding, "buy", { itemId }, "run-1:call-1")).toMatchObject({ applied: true });
    expect(await callClipcityAgentTool(binding, "buy", { itemId }, "run-1:call-1")).toMatchObject({ applied: false });
    expect(await callClipcityAgentTool(binding, "owned_items", {})).toEqual([expect.objectContaining({ itemId })]);
    expect(await callClipcityAgentTool({ ...binding, agentId: otherAgentId }, "owned_items", {})).toEqual([]);
    expect((await callClipcityAgentTool(binding, "statement", {})).some((line) =>
      line.merchant === "Furniture" && line.agentMessage.includes("You bought"))).toBe(true);
    expect(await callClipcityAgentTool({ ...binding, agentId: otherAgentId }, "statement", {})).toEqual([]);
    expect(await clipcityEconomyService(db).balance(companyId, agentId)).toBe(1_300);
  });
});
