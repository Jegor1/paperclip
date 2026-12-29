import { and, cosineDistance, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, clipcityCityRules, clipcityFines, clipcityLaws, clipcityPrecedents, type Db } from "@paperclipai/db";
import { INITIAL_CITY_RULES, INITIAL_LAWS, createLawSearch } from "./clipcity-law.js";

export const LEGAL_EMBEDDING_DIMENSIONS = 1536;

export function assertLegalEmbedding(vector: number[]): void {
  if (vector.length !== LEGAL_EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
    throw new TypeError(`legal embedding must contain ${LEGAL_EMBEDDING_DIMENSIONS} finite numbers`);
  }
}

export async function clipcityLawRole(db: Db, companyId: string, agentId: string): Promise<string | null> {
  const [agent] = await db.select({ role: agents.role }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId), ne(agents.status, "terminated"))).limit(1);
  return agent?.role ?? null;
}

/** Company-scoped pgvector retrieval. A configured embedding provider is supplied by the owning tool. */
export function clipcityLawSearch(db: Db, embed: (text: string) => Promise<number[]>) {
  return createLawSearch({
    getRole: (companyId, agentId) => clipcityLawRole(db, companyId, agentId),
    embed: async (query) => {
      const vector = await embed(query);
      assertLegalEmbedding(vector);
      return vector;
    },
    findLaws: async (companyId, vector, limit) => {
      const newer = alias(clipcityLaws, "newer_law");
      const score = sql<number>`1 - (${cosineDistance(clipcityLaws.embedding, vector)})`;
      return db.select({ id: clipcityLaws.id, title: clipcityLaws.title, version: clipcityLaws.version, bodyEn: clipcityLaws.bodyEn, score })
        .from(clipcityLaws)
        .where(and(eq(clipcityLaws.companyId, companyId), isNotNull(clipcityLaws.embedding), lte(clipcityLaws.effectiveFrom, new Date()),
          notExists(db.select({ id: newer.id }).from(newer).where(and(eq(newer.companyId, clipcityLaws.companyId),
            eq(newer.title, clipcityLaws.title), lt(clipcityLaws.version, newer.version), lte(newer.effectiveFrom, new Date()))))))
        .orderBy(desc(score)).limit(limit);
    },
    findRules: async (companyId, query, limit) => {
      const newer = alias(clipcityCityRules, "newer_rule");
      const rank = sql<number>`ts_rank(to_tsvector('english', ${clipcityCityRules.bodyEn}), plainto_tsquery('english', ${query}))`;
      return db.select({ id: clipcityCityRules.id, code: clipcityCityRules.code, version: clipcityCityRules.version, bodyEn: clipcityCityRules.bodyEn, score: rank })
        .from(clipcityCityRules)
        .where(and(eq(clipcityCityRules.companyId, companyId), lte(clipcityCityRules.effectiveFrom, new Date()),
          notExists(db.select({ id: newer.id }).from(newer).where(and(eq(newer.companyId, clipcityCityRules.companyId),
            eq(newer.code, clipcityCityRules.code), lt(clipcityCityRules.version, newer.version), lte(newer.effectiveFrom, new Date())))),
          sql`to_tsvector('english', ${clipcityCityRules.bodyEn}) @@ plainto_tsquery('english', ${query})`))
        .orderBy(desc(rank)).limit(limit);
    },
    findPrecedents: async (companyId, vector, limit) => {
      const score = sql<number>`1 - (${cosineDistance(clipcityPrecedents.embedding, vector)})`;
      return db.select({ id: clipcityPrecedents.id, summaryEn: clipcityPrecedents.summaryEn, score })
        .from(clipcityPrecedents)
        .innerJoin(clipcityFines, and(eq(clipcityFines.id, clipcityPrecedents.fineId), eq(clipcityFines.companyId, clipcityPrecedents.companyId)))
        .where(and(eq(clipcityPrecedents.companyId, companyId), isNotNull(clipcityPrecedents.embedding), lte(clipcityPrecedents.finalAt, new Date()),
          isNotNull(clipcityFines.verdictAt), inArray(clipcityFines.status, ["confirmed", "cancelled_good_faith", "unfounded", "pardoned"])))
        .orderBy(desc(score)).limit(limit);
    },
  });
}

/** Precompute embeddings before the transaction, then seed both legal bodies atomically and idempotently. */
export async function seedClipcityLegalCorpus(db: Db, companyId: string, embed: (text: string) => Promise<number[]>) {
  const [seededLaws, seededRules, unembeddedLaws] = await Promise.all([
    db.select({ title: clipcityLaws.title, version: clipcityLaws.version }).from(clipcityLaws).where(eq(clipcityLaws.companyId, companyId)),
    db.select({ code: clipcityCityRules.code, version: clipcityCityRules.version }).from(clipcityCityRules).where(eq(clipcityCityRules.companyId, companyId)),
    db.select({ id: clipcityLaws.id, title: clipcityLaws.title, bodyEn: clipcityLaws.bodyEn }).from(clipcityLaws)
      .where(and(eq(clipcityLaws.companyId, companyId), isNull(clipcityLaws.embedding))),
  ]);
  const lawKeys = new Set(seededLaws.map((row) => `${row.title}:${row.version}`));
  const ruleKeys = new Set(seededRules.map((row) => `${row.code}:${row.version}`));
  const missingLaws = INITIAL_LAWS.filter((law) => !lawKeys.has(`${law.id} — ${law.title}:${law.version}`));
  const missingRules = INITIAL_CITY_RULES.filter((rule) => !ruleKeys.has(`${rule.id}:${rule.version}`));
  if (!missingLaws.length && !missingRules.length && !unembeddedLaws.length) return;
  const [lawVectors, legacyVectors] = await Promise.all([
    Promise.all(missingLaws.map(async (law) => {
      const vector = await embed(`${law.title}\n${law.bodyEn}`);
      assertLegalEmbedding(vector);
      return vector;
    })),
    Promise.all(unembeddedLaws.map(async (law) => {
      const vector = await embed(`${law.title}\n${law.bodyEn}`);
      assertLegalEmbedding(vector);
      return vector;
    })),
  ]);
  const effectiveFrom = new Date("2026-12-23T00:00:00Z");
  await db.transaction(async (tx) => {
    for (const [index, law] of unembeddedLaws.entries()) {
      await tx.update(clipcityLaws).set({ embedding: legacyVectors[index]! })
        .where(and(eq(clipcityLaws.id, law.id), eq(clipcityLaws.companyId, companyId), isNull(clipcityLaws.embedding)));
    }
    for (const [index, law] of missingLaws.entries()) {
      await tx.insert(clipcityLaws).values({ companyId, version: law.version, title: `${law.id} — ${law.title}`, bodyEn: law.bodyEn, embedding: lawVectors[index]!, effectiveFrom })
        .onConflictDoNothing({ target: [clipcityLaws.companyId, clipcityLaws.title, clipcityLaws.version] });
    }
    for (const rule of missingRules) {
      await tx.insert(clipcityCityRules).values({ companyId, code: rule.id, version: rule.version, bodyEn: `${rule.id} — ${rule.bodyEn}`, effectiveFrom })
        .onConflictDoNothing({ target: [clipcityCityRules.companyId, clipcityCityRules.code, clipcityCityRules.version] });
    }
  });
}
