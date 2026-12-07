import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, issueThreadInteractions } from "@paperclipai/db";
import { reconcileLostInteractionWakes } from "../services/recovery/lost-interaction-wakes.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

// AGE-8328: il run accodato alla creazione dell'interazione non deve nascondere un interlocutore che non è mai partito.
d("reconcileLostInteractionWakes con DB reale", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-lost-interaction-");
    db = createDb(tempDb.connectionString);
  }, 30_000);
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(runStatus: "queued" | "running") {
    const companyId = randomUUID(); const agentId = randomUUID(); const issueId = randomUUID();
    const created = new Date(Date.now() - 60 * 60 * 1000);
    await db.insert(companies).values({ id: companyId, name: `L ${companyId}`, issuePrefix: `LI${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Direzione", role: "ceo", status: "active", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "t", status: "in_review" });
    await db.insert(issueThreadInteractions).values({
      companyId, issueId, kind: "request_confirmation", status: "pending", addresseeAgentId: agentId,
      payload: {} as never, createdAt: created,
    });
    await db.insert(heartbeatRuns).values({
      companyId, agentId, status: runStatus, invocationSource: "automation", contextSnapshot: { issueId },
      createdAt: new Date(created.getTime() + 1000), startedAt: runStatus === "running" ? new Date(created.getTime() + 2000) : null,
    });
    return agentId;
  }

  it("run solo accodato: riaccoda il wake", async () => {
    const agentId = await seed("queued");
    const wake = vi.fn(async () => undefined);
    const r = await reconcileLostInteractionWakes(db, wake);
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({ agentId, reason: "retry" }));
    expect(r.retried).toBeGreaterThanOrEqual(1);
  });
  it("run realmente avviato: non fa nulla", async () => {
    const agentId = await seed("running");
    const wake = vi.fn(async () => undefined);
    await reconcileLostInteractionWakes(db, wake);
    expect(wake).not.toHaveBeenCalledWith(expect.objectContaining({ agentId }));
  });
});
