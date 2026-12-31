import { randomUUID } from "node:crypto";
import {
  agentWakeupRequests,
  agents,
  chatActions,
  chatEndpoints,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { readChatControlRecoveryStop } from "../services/chat-control-recovery-stop.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("chat control recovery stop: system continuation roots", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("chat-control-continuation-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Continuation fixture", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Continuation agent", adapterType: "process" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Continuation task" });
    return { companyId, agentId, issueId };
  }
  type F = Awaited<ReturnType<typeof fixture>>;

  async function systemContinuationWake(f: F, reason = "issue_continuation_needed") {
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId, agentId: f.agentId, source: "automation", reason,
      status: "queued", requestedByActorType: "system", requestedByActorId: null,
    }).returning();
    return wake;
  }
  async function run(f: F, values: Partial<typeof heartbeatRuns.$inferInsert>) {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, status: "queued", invocationSource: "automation",
      contextSnapshot: { issueId: f.issueId }, ...values,
    }).returning();
    return row;
  }
  const scopeOf = (f: F, sourceRunId: string) => ({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, sourceRunId });

  it("clears a queued retry of a cancelled system continuation", async () => {
    const f = await fixture();
    const wake = await systemContinuationWake(f);
    const root = await run(f, { wakeupRequestId: wake.id, status: "cancelled" });
    const retryWake = await systemContinuationWake(f);
    const retry = await run(f, { wakeupRequestId: retryWake.id, retryOfRunId: root.id });
    expect(await readChatControlRecoveryStop(db, scopeOf(f, retry.id))).toEqual({ kind: "clear" });
  });

  it.each(["issue_continuation_needed", "issue_status_changed"])(
    "clears a system continuation root without retry_of or chat action (%s)",
    async (reason) => {
      const f = await fixture();
      const wake = await systemContinuationWake(f, reason);
      const root = await run(f, { wakeupRequestId: wake.id });
      expect(await readChatControlRecoveryStop(db, scopeOf(f, root.id))).toEqual({ kind: "clear" });
    },
  );

  it("stays unresolved when the chain reaches a chat action that cannot be verified", async () => {
    const f = await fixture();
    const wake = await systemContinuationWake(f);
    const [application] = await db.insert(toolApplications).values({ companyId: f.companyId, name: "Slack", type: "chat" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: f.companyId, applicationId: application.id, name: "Slack", uid: randomUUID(), transport: "chat_sdk", connectionPurpose: "channel" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ companyId: f.companyId, connectionId: connection.id, provider: "slack", publicId: randomUUID(), assignedAgentId: f.agentId, status: "active" }).returning();
    await db.insert(chatActions).values({
      id: wake.id, companyId: f.companyId, endpointId: endpoint.id, kind: "inbound_wakeup",
      providerActionId: `inbound_wakeup:${randomUUID()}`, status: "processed", payload: {},
    });
    const root = await run(f, { wakeupRequestId: wake.id, status: "cancelled" });
    const retryWake = await systemContinuationWake(f);
    const retry = await run(f, { wakeupRequestId: retryWake.id, retryOfRunId: root.id });
    expect(await readChatControlRecoveryStop(db, scopeOf(f, root.id))).toEqual({ kind: "unresolved" });
    expect(await readChatControlRecoveryStop(db, scopeOf(f, retry.id))).toEqual({ kind: "unresolved" });
  });
});
