import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, isNull, lte, notInArray } from "drizzle-orm";
import { type Db, companySecrets, companySecretVersions, connectionGrants, toolConnections } from "@paperclipai/db";
import { aiConnectionMetadataSchema, type AiConnectionMetadata } from "@paperclipai/shared";
import { testEnvironment as testClaudeEnvironment } from "@paperclipai/adapter-claude-local/server";
import { fetchCodexQuota, withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { managedAiHomeEnvironment } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { validateAiApiKey } from "./ai-api-key-test.js";
import { syncConnectionCredentialBindings } from "./connection-credential-bindings.js";
import { secretService } from "./secrets.js";

/**
 * A grant in needs_reauthorization is not necessarily dead: a failure that had
 * nothing to do with the provider used to revoke working credentials. Ask the
 * provider about the saved credential, then about earlier versions, and restore
 * the first one it accepts.
 */

const MAX_PREVIOUS_VERSIONS = 5;
const ACTOR = "ai_connection_revalidation";

export type AiCredentialProbe = (input: { companyId: string; metadata: AiConnectionMetadata; value: string }) => Promise<boolean>;

async function probeClaudeSubscription(companyId: string, token: string) {
  // A host API key would answer in place of the token being checked.
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return false;
  const home = await mkdtemp(path.join(os.tmpdir(), "paperclip-ai-revalidate-"));
  try {
    await mkdir(path.join(home, "provider"), { mode: 0o700 });
    // The same hello probe as the environment Test of a managed connection.
    const result = await testClaudeEnvironment({ companyId, adapterType: "claude_local", config: {
      engine: "cli", cwd: home, managedAiConnection: true,
      env: { ...managedAiHomeEnvironment(home), CLAUDE_CODE_OAUTH_TOKEN: token },
    } });
    // Anything else, including an unreachable provider, is not a yes.
    return result.checks.some((check) => check.code === "claude_hello_probe_passed"
      || check.code === "claude_hello_probe_usage_limited");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Live provider validation. Throws or returns false unless the provider accepted the credential. */
export const probeAiCredential: AiCredentialProbe = async ({ companyId, metadata, value }) => {
  if (metadata.method === "api_key") {
    await validateAiApiKey(metadata.provider, value);
    return true;
  }
  if (metadata.provider === "anthropic") return probeClaudeSubscription(companyId, value);
  if (metadata.provider === "openai") {
    const tokens = JSON.parse(value).tokens;
    await fetchCodexQuota(tokens.access_token, tokens.account_id);
    return true;
  }
  return false;
};

const running = new WeakMap<Db, Promise<{ restored: number }>>();

export function aiConnectionRevalidationService(db: Db, deps: { probe?: AiCredentialProbe } = {}) {
  const probe = deps.probe ?? probeAiCredential;

  /** One saved version, read through the same ownership checks a run goes through. */
  async function readVersion(
    connection: typeof toolConnections.$inferSelect,
    grant: typeof connectionGrants.$inferSelect,
    configPath: string,
    secret: typeof companySecrets.$inferSelect,
    version: number,
  ) {
    const context = { consumerType: "tool_connection" as const, consumerId: connection.id, configPath,
      responsibleUserId: grant.subjectUserId, actorType: "system" as const, actorId: ACTOR };
    if (secret.scope !== "user") {
      return secretService(db).resolveSecretValue(grant.companyId, secret.id, version, context);
    }
    if (secret.ownerUserId !== grant.subjectUserId || !secret.userSecretDefinitionId) throw new Error("Credential ownership mismatch");
    const result = await secretService(db).resolveUserSecretValue(grant.companyId, {
      definitionId: secret.userSecretDefinitionId, responsibleUserId: secret.ownerUserId, required: true, version,
    }, context);
    if (!result) throw new Error("Saved version unavailable");
    return result.value;
  }

  async function revalidate(connection: typeof toolConnections.$inferSelect, grant: typeof connectionGrants.$inferSelect) {
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
    if (!metadata.success || metadata.data.routing) return false;
    const ref = grant.credentialSecretRefs.find((candidate) => candidate.configPath === "ai.credential");
    if (!ref || (ref.versionSelector ?? "latest") !== "latest") return false;
    const companyId = grant.companyId;
    const [secret] = await db.select().from(companySecrets)
      .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, ref.secretId)));
    if (!secret || secret.status !== "active") return false;
    const versions = await db.select({ version: companySecretVersions.version, hash: companySecretVersions.valueSha256 })
      .from(companySecretVersions).where(and(
        eq(companySecretVersions.secretId, secret.id),
        lte(companySecretVersions.version, secret.latestVersion),
        isNull(companySecretVersions.revokedAt),
        notInArray(companySecretVersions.status, ["disabled", "destroyed"]),
      )).orderBy(desc(companySecretVersions.version)).limit(MAX_PREVIOUS_VERSIONS + 1);

    // A metadata edit while revoked drops this connection's secret declarations.
    await syncConnectionCredentialBindings(db, connection, grant.credentialSecretRefs);

    const tried = new Set<string>();
    for (const { version, hash } of versions) {
      if (tried.has(hash)) continue;
      tried.add(hash);
      let value: string;
      try {
        value = await readVersion(connection, grant, ref.configPath, secret, version);
        // Errors may quote credential material: they are never logged.
        if (!await probe({ companyId, metadata: metadata.data, value })) continue;
      } catch {
        continue;
      }
      return restore({ connection, grant, secret, secretId: secret.id, version, value, provider: metadata.data.provider });
    }
    return false;
  }

  /** The probe ran without locks: commit only if nobody changed anything meanwhile. */
  async function restore(input: {
    connection: typeof toolConnections.$inferSelect;
    grant: typeof connectionGrants.$inferSelect;
    secret: typeof companySecrets.$inferSelect;
    secretId: string;
    version: number;
    value: string;
    provider: string;
  }) {
    const { connection, secretId, version, value, provider } = input;
    const companyId = input.grant.companyId;
    return withAccountHomeSecretMutationLock(undefined, companyId, () => db.transaction(async (tx) => {
      const [grant] = await tx.select().from(connectionGrants).where(and(
        eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, input.grant.id),
      )).for("update", { noWait: true });
      if (!grant || grant.status !== "needs_reauthorization" || grant.revokedAt
        || grant.updatedAt.getTime() !== input.grant.updatedAt.getTime()) return false;
      const [secret] = await tx.select().from(companySecrets).where(and(
        eq(companySecrets.companyId, companyId), eq(companySecrets.id, secretId),
      )).for("update", { noWait: true });
      if (!secret || secret.status !== "active" || secret.latestVersion !== input.secret.latestVersion
        || secret.aiSessionEpoch !== input.secret.aiSessionEpoch) return false;
      if (version !== secret.latestVersion) {
        await secretService(tx).rotate(secretId, { value, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
      }
      await tx.update(connectionGrants).set({ status: "active", updatedAt: new Date() })
        .where(eq(connectionGrants.id, grant.id));
      await tx.update(toolConnections).set({ healthStatus: "ok", healthMessage: null, updatedAt: new Date() })
        .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, connection.id)));
      await syncConnectionCredentialBindings(tx, connection);
      await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: ACTOR,
        action: "ai_connection.credential_restored", entityType: "tool_connection", entityId: connection.id,
        details: { provider, grantId: grant.id, restoredFromVersion: version } });
      return true;
    }));
  }

  async function sweep() {
    const candidates = await db.select({ grant: connectionGrants, connection: toolConnections }).from(connectionGrants)
      .innerJoin(toolConnections, and(eq(toolConnections.id, connectionGrants.connectionId),
        eq(toolConnections.companyId, connectionGrants.companyId)))
      .where(and(eq(connectionGrants.status, "needs_reauthorization"), isNull(connectionGrants.revokedAt),
        eq(toolConnections.connectionPurpose, "ai"), eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active")));
    let restored = 0;
    for (const { connection, grant } of candidates) {
      try {
        if (await revalidate(connection, grant)) restored += 1;
      } catch {
        logger.warn({ grantId: grant.id }, "AI connection revalidation deferred");
      }
    }
    return { restored };
  }

  /** One sweep at a time per database: a second call joins the running one. */
  function run() {
    let current = running.get(db);
    if (!current) {
      current = sweep().finally(() => running.delete(db));
      running.set(db, current);
    }
    return current;
  }

  return { run };
}
