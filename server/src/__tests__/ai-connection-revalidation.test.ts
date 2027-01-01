import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, companyMemberships, companySecretVersions, connectionGrants, createDb, toolConnections } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionRevalidationService } from "../services/ai-connection-revalidation.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { syncConnectionCredentialBindings } from "../services/connection-credential-bindings.js";
import { secretService } from "../services/secrets.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
const companyId = randomUUID();

beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-ai-revalidation-")));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "ai-revalidation-fixture");
  database = await startEmbeddedPostgresTestDatabase("paperclip-ai-revalidation-db-");
  db = createDb(database.connectionString);
  await db.insert(companies).values({ id: companyId, name: "Revalidation", issuePrefix: "REV" });
  await db.insert(agents).values({ id: randomUUID(), companyId, name: "Nova", adapterType: "claude_local" });
}, 90000);
afterAll(async () => { await database?.cleanup(); vi.unstubAllEnvs(); if (home) await rm(home, { recursive: true, force: true }); });
// Every test sees only its own revoked grant.
beforeEach(async () => { await db.update(connectionGrants).set({ status: "revoked" }); });

/** A grant whose saved values are `values` (oldest first), then wrongly revoked. */
async function revoked(values: string[], ownership: "personal" | "shared" = "personal") {
  const owner = randomUUID();
  await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "member" });
  const account = await aiConnectionService(db).save(companyId, owner, { provider: "anthropic", method: "subscription", ownership, name: owner, loginSessionId: "fixture", agentIds: [], allAgents: true }, values[0]!);
  const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, account.grantId));
  const secretId = grant!.credentialSecretRefs[0]!.secretId;
  for (const value of values.slice(1)) await secretService(db).rotate(secretId, { value }, { userId: owner });
  await db.update(connectionGrants).set({ status: "needs_reauthorization" }).where(eq(connectionGrants.id, account.grantId));
  await db.update(toolConnections).set({ healthStatus: "error", healthMessage: "Sign in again." }).where(eq(toolConnections.id, account.connectionId));
  const state = async () => ({
    grant: (await db.select().from(connectionGrants).where(eq(connectionGrants.id, account.grantId)))[0]!,
    connection: (await db.select().from(toolConnections).where(eq(toolConnections.id, account.connectionId)))[0]!,
    versions: (await db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, secretId))).length,
    value: await aiConnectionService(db).credential({
      connection: (await db.select().from(toolConnections).where(eq(toolConnections.id, account.connectionId)))[0]!,
      grant: (await db.select().from(connectionGrants).where(eq(connectionGrants.id, account.grantId)))[0]!,
    }),
  });
  return { ...account, secretId, state };
}
const accepting = (...valid: string[]) => vi.fn(async ({ value }: { value: string }) => valid.includes(value));

describe("AI connection revalidation", () => {
  it("restores the newest previous version the provider accepts", async () => {
    const account = await revoked(["older-valid", "newer-valid", "expired"]);
    const probe = accepting("older-valid", "newer-valid");
    await expect(aiConnectionRevalidationService(db, { probe }).run()).resolves.toEqual({ restored: 1 });
    expect(probe.mock.calls.map(([input]) => input.value)).toEqual(["expired", "newer-valid"]);
    const state = await account.state();
    expect(state.grant.status).toBe("active");
    expect(state.connection).toMatchObject({ healthStatus: "ok", healthMessage: null });
    expect(state.value).toBe("newer-valid");
    expect(state.versions).toBe(4);
    const [log] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, account.connectionId), eq(activityLog.action, "ai_connection.credential_restored")));
    expect(log!.details).toMatchObject({ grantId: account.grantId, provider: "anthropic", restoredFromVersion: 2 });
  });

  it("reactivates without a new version when the current credential still works", async () => {
    const account = await revoked(["still-valid"]);
    await expect(aiConnectionRevalidationService(db, { probe: accepting("still-valid") }).run()).resolves.toEqual({ restored: 1 });
    expect(await account.state()).toMatchObject({ value: "still-valid", versions: 1, grant: { status: "active" } });
  });

  it("restores a company-shared connection whose bindings were dropped", async () => {
    const account = await revoked(["shared-valid", "expired"], "shared");
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, account.connectionId));
    await syncConnectionCredentialBindings(db, connection!);
    await expect(aiConnectionRevalidationService(db, { probe: accepting("shared-valid") }).run()).resolves.toEqual({ restored: 1 });
    expect(await account.state()).toMatchObject({ value: "shared-valid", grant: { status: "active" } });
  });

  it("skips revoked versions and looks at no more than five previous ones", async () => {
    const account = await revoked(["too-old", "v2", "v3", "v4", "v5", "revoked-version", "expired"]);
    await db.update(companySecretVersions).set({ revokedAt: new Date() })
      .where(and(eq(companySecretVersions.secretId, account.secretId), eq(companySecretVersions.version, 6)));
    const probe = accepting("revoked-version");
    await expect(aiConnectionRevalidationService(db, { probe }).run()).resolves.toEqual({ restored: 0 });
    expect(probe.mock.calls.map(([input]) => input.value)).toEqual(["expired", "v5", "v4", "v3", "v2", "too-old"]);
  });

  it("leaves the grant untouched when the provider accepts nothing or cannot be reached", async () => {
    const account = await revoked(["one", "two"]);
    const probe = vi.fn(async () => { throw new Error("network unreachable"); });
    await expect(aiConnectionRevalidationService(db, { probe }).run()).resolves.toEqual({ restored: 0 });
    expect(await account.state()).toMatchObject({ value: "two", versions: 2, grant: { status: "needs_reauthorization" }, connection: { healthStatus: "error" } });
  });

  it("never touches a grant revoked by a user or changed while probing", async () => {
    const removed = await revoked(["removed"]);
    await db.update(connectionGrants).set({ revokedAt: new Date() }).where(eq(connectionGrants.id, removed.grantId));
    const changed = await revoked(["changed"]);
    const probe = vi.fn(async () => {
      await db.update(connectionGrants).set({ status: "revoked", updatedAt: new Date() }).where(eq(connectionGrants.id, changed.grantId));
      return true;
    });
    await expect(aiConnectionRevalidationService(db, { probe }).run()).resolves.toEqual({ restored: 0 });
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await changed.state()).grant.status).toBe("revoked");
    expect((await removed.state()).grant.status).toBe("needs_reauthorization");
  });

  it("never runs two sweeps at once", async () => {
    await revoked(["valid"]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const probe = vi.fn(async () => { await held; return true; });
    const service = aiConnectionRevalidationService(db, { probe });
    const both = Promise.all([service.run(), aiConnectionRevalidationService(db, { probe }).run()]);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    release();
    await expect(both).resolves.toEqual([{ restored: 1 }, { restored: 1 }]);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
