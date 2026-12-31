import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { createAgentKeySchema } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { mailboxGatewayScopeGuard } from "../middleware/mailbox-gateway-scope.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describe("scope mailbox_gateway (schema)", () => {
  it("si può chiedere solo con la forma esatta", () => {
    expect(createAgentKeySchema.safeParse({ name: "g", scope: { kind: "mailbox_gateway" } }).success).toBe(true);
    expect(createAgentKeySchema.safeParse({ name: "g", scope: { kind: "mailbox_gateway", extra: 1 } }).success).toBe(false);
  });
});

describeDb("scope mailbox_gateway (guardia)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyA = randomUUID(), companyB = randomUUID();
  const keyAgent = randomUUID(), local = randomUUID(), foreign = randomUUID(), runA = randomUUID(), runB = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mailbox-gateway-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyA, name: "A", issuePrefix: "MGA" },
      { id: companyB, name: "B", issuePrefix: "MGB" },
    ]);
    await db.insert(agents).values([
      { id: keyAgent, companyId: companyA, name: "Gateway", role: "engineer", status: "idle", adapterType: "claude_local" },
      {
        id: local, companyId: companyA, name: "Locale", role: "engineer", status: "idle", adapterType: "claude_local",
        adapterConfig: {
          model: "x", command: "segreto-comando",
          env: {
            AI_LOCALE_SOLO: { type: "plain", value: "1" },
            CLAUDE_CODE_EXECUTABLE: "/usr/bin/claude-locale",
            ANTHROPIC_API_KEY: { type: "plain", value: "sk-ant-NONDEVEUSCIRE" },
            ALTRA: "valore-riservato",
            SEGRETO: { type: "secret_ref", secretId: randomUUID() },
          },
        },
      },
      { id: foreign, companyId: companyB, name: "Altra", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: { env: { AI_LOCALE_SOLO: "1" } } },
    ]);
    await db.insert(heartbeatRuns).values([
      { id: runA, companyId: companyA, agentId: local, status: "running" },
      { id: runB, companyId: companyB, agentId: foreign, status: "running" },
    ]);
  }, 30_000);
  afterAll(async () => { await tempDb?.cleanup(); });

  function app(kind: string) {
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: keyAgent, companyId: companyA, keyId: randomUUID(), keyScope: { kind } as never, source: "agent_key" } as never;
      next();
    });
    a.use(mailboxGatewayScopeGuard(db));
    a.use((_req, res) => res.status(200).json({ leaked: true }));
    return a;
  }

  it("legge un giro e un agente della stessa azienda, con forma attesa e solo due variabili in chiaro", async () => {
    const gw = app("mailbox_gateway");
    const run = await request(gw).get(`/api/heartbeat-runs/${runA}`);
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ id: runA, agentId: local, status: "running", companyId: companyA });
    const ag = await request(gw).get(`/api/agents/${local}?x=1`);
    expect(ag.status).toBe(200);
    expect(ag.body.adapterType).toBe("claude_local");
    expect(ag.body.adapterConfig.env).toEqual({
      AI_LOCALE_SOLO: { type: "plain", value: "1" },
      CLAUDE_CODE_EXECUTABLE: { type: "plain", value: "/usr/bin/claude-locale" },
    });
    const text = JSON.stringify(ag.body);
    for (const s of ["sk-ant", "valore-riservato", "segreto-comando", "ANTHROPIC_API_KEY", "SEGRETO"]) expect(text).not.toContain(s);
  });

  it("rifiuta giro e agente di un'altra azienda", async () => {
    const gw = app("mailbox_gateway");
    expect((await request(gw).get(`/api/heartbeat-runs/${runB}`)).status).toBe(404);
    expect((await request(gw).get(`/api/agents/${foreign}`)).status).toBe(404);
  });

  it("403 su POST/PATCH/PUT/DELETE e su GET di altre rotte", async () => {
    const gw = app("mailbox_gateway");
    for (const [m, p] of [
      ["post", `/api/agents/${local}`], ["patch", `/api/agents/${local}`], ["put", `/api/agents/${local}`],
      ["delete", `/api/agents/${local}`], ["post", `/api/heartbeat-runs/${runA}/cancel`], ["delete", `/api/heartbeat-runs/${runA}`],
      ["get", `/api/agents/${local}/configuration`], ["get", `/api/agents/${local}/keys`], ["get", `/api/agents/me`],
      ["get", `/api/agents`], ["get", `/api/companies`], ["get", `/api/heartbeat-runs/${runA}/log`],
      ["get", `/api/agents/${local}/`], ["get", `/api/agents/${local}%2Fkeys`], ["get", `/api/health`], ["get", `/mcp`],
    ] as const) {
      const r = await (request(gw) as any)[m](p);
      expect(r.status, `${m} ${p}`).toBe(403);
    }
  });

  it("non tocca le altre chiavi", async () => {
    const r = await request(app("standard")).get(`/api/agents/${local}`);
    expect(r.body).toEqual({ leaked: true });
  });
});
