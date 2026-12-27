import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, clipcityPayGrades, companies, createDb, heartbeatRuns, issueComments, issues,
  startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "@paperclipai/db";
import { verifiedPerformanceScores } from "../services/clipcity-performance.js";

describe("FR-036 verified monthly performance source", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  let agentId: string;
  let issueId: string;
  let runId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-performance-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Performance city", issuePrefix: "PER" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", role: "developer" }).returning();
    agentId = agent!.id;
    await db.insert(clipcityPayGrades).values({ companyId, role: "developer", class: "specialist", ralEur: 36_000, monthlyCoins: 3_000 });
    const [issue] = await db.insert(issues).values({ companyId, title: "Completed work", status: "done",
      assigneeAgentId: agentId, identifier: "PER-1", completedAt: new Date("2027-01-05T00:00:00Z") }).returning();
    issueId = issue!.id;
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, issueId, status: "succeeded",
      startedAt: new Date("2027-01-04T00:00:00Z"), finishedAt: new Date("2027-01-05T00:00:00Z") }).returning();
    runId = run!.id;
    await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
      createdByRunId: runId, body: "PROVA 1: pnpm test passes on commit abcdef0",
      createdAt: new Date("2027-01-05T00:00:00Z") });
  }, 90_000);

  afterAll(async () => { await database?.cleanup(); }, 30_000);

  const evidence = () => async (_companyId: string, key: string) => {
    if (key === "registro") return { troncato: false, giri: [{ runId, issueId, agentId, esito: "riuscito" }] };
    if (key === "valutazioni") return { troncato: false, valutazioni: [{ id: "evaluation-1", giroId: runId, agentId,
      valutazione: "OK", ts: "2027-02-01T00:00:00Z" }] };
    return { troncato: false, punti: [] };
  };

  it("FR-036 scores only a held task with a successful real run, closure proof and ex-post verdict", async () => {
    expect(await verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01", evidence()))
      .toEqual([{ agentId, p: 1 }]);
  });

  it("FR-036 refuses truncated or unavailable registry evidence instead of inventing P", async () => {
    await expect(verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01",
      async (_companyId, key) => key === "registro" ? { troncato: true, giri: [] } : evidence()(_companyId, key)))
      .rejects.toThrow(/truncat|incomplete/i);
    await expect(verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01",
      async () => { throw new Error("Registry unavailable"); })).rejects.toThrow(/Registry unavailable/);
  });

  it("FR-036 keeps the bonus pending when a held task has no ex-post verdict", async () => {
    await expect(verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01",
      async (_companyId, key) => key === "valutazioni"
        ? { troncato: false, valutazioni: [] } : evidence()(_companyId, key)))
      .rejects.toThrow(/verified evaluation/i);
  });

  it("FR-036 ignores unrelated registry runs without a task", async () => {
    const read = async (_companyId: string, key: string) => key === "registro"
      ? { troncato: false, giri: [
        { runId: randomUUID(), issueId: null, agentId, esito: "riuscito" },
        { runId, issueId, agentId, esito: "riuscito" },
      ] }
      : evidence()(_companyId, key);
    expect(await verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01", read))
      .toEqual([{ agentId, p: 1 }]);
  });

  it("FR-036 reads a verified month completely when the registry page is truncated", async () => {
    const read = async (_companyId: string, key: string, params: { da: string; a: string; limite: number }) => {
      expect(params.limite).toBeLessThanOrEqual(1000);
      if (key !== "registro") return evidence()(_companyId, key);
      if (params.da === "2027-01-01T00:00:00.000Z" && params.a === "2027-02-01T00:00:00.000Z")
        return { troncato: true, giri: [{ runId, issueId, agentId, esito: "riuscito" }] };
      const taskRun = "2027-01-04T00:00:00.000Z" >= params.da && "2027-01-04T00:00:00.000Z" < params.a;
      return { troncato: false, giri: taskRun ? [{ runId, issueId, agentId, esito: "riuscito" }] : [] };
    };
    expect(await verifiedPerformanceScores(db, companyId, "2027-01", "2027-03-01", read))
      .toEqual([{ agentId, p: 1 }]);
  });
});
