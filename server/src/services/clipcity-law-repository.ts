import { and, cosineDistance, desc, eq, isNotNull, lte, ne, sql } from "drizzle-orm";
import { agents, clipcityCityRules, clipcityLaws, clipcityPrecedents, type Db } from "@paperclipai/db";
import { INITIAL_CITY_RULES, INITIAL_LAWS, createLawSearch } from "./clipcity-law.js";

export const LEGAL_EMBEDDING_DIMENSIONS = 1536;

function assertEmbedding(vector: number[]): void {
  if (vector.length !== LEGAL_EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
    throw new TypeError(`legal embedding must contain ${LEGAL_EMBEDDING_DIMENSIONS} finite numbers`);
  }
}

/** Company-scoped pgvector retrieval. A configured embedding provider is supplied by the owning tool. */
export function clipcityLawSearch(db: Db, embed: (text: string) => Promise<number[]>) {
  return createLawSearch({
    getRole: async (companyId, agentId) => {
      const [agent] = await db.select({ role: agents.role }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId), ne(agents.status, "terminated"))).limit(1);
      return agent?.role ?? null;
    },
    embed: async (query) => {
      const vector = await embed(query);
      assertEmbedding(vector);
      return vector;
    },
    findLaws: async (companyId, vector, limit) => {
      const score = sql<number>`1 - (${cosineDistance(clipcityLaws.embedding, vector)})`;
      return db.select({ id: clipcityLaws.id, title: clipcityLaws.title, version: clipcityLaws.version, bodyEn: clipcityLaws.bodyEn, score })
        .from(clipcityLaws)
        .where(and(eq(clipcityLaws.companyId, companyId), isNotNull(clipcityLaws.embedding), lte(clipcityLaws.effectiveFrom, new Date())))
        .orderBy(desc(score)).limit(limit);
    },
    findRules: async (companyId, query, limit) => {
      const rank = sql<number>`ts_rank(to_tsvector('english', ${clipcityCityRules.bodyEn}), plainto_tsquery('english', ${query}))`;
      return db.select({ id: clipcityCityRules.id, code: clipcityCityRules.code, version: clipcityCityRules.version, bodyEn: clipcityCityRules.bodyEn, score: rank })
        .from(clipcityCityRules)
        .where(and(eq(clipcityCityRules.companyId, companyId), lte(clipcityCityRules.effectiveFrom, new Date()), sql`to_tsvector('english', ${clipcityCityRules.bodyEn}) @@ plainto_tsquery('english', ${query})`))
        .orderBy(desc(rank)).limit(limit);
    },
    findPrecedents: async (companyId, vector, limit) => {
      const score = sql<number>`1 - (${cosineDistance(clipcityPrecedents.embedding, vector)})`;
      return db.select({ id: clipcityPrecedents.id, summaryEn: clipcityPrecedents.summaryEn, score })
        .from(clipcityPrecedents)
        .where(and(eq(clipcityPrecedents.companyId, companyId), isNotNull(clipcityPrecedents.embedding), lte(clipcityPrecedents.finalAt, new Date())))
        .orderBy(desc(score)).limit(limit);
    },
  });
}

/** Precompute embeddings before the transaction, then seed both legal bodies atomically and idempotently. */
export async function seedClipcityLegalCorpus(db: Db, companyId: string, embed: (text: string) => Promise<number[]>) {
  const lawVectors = await Promise.all(INITIAL_LAWS.map(async (law) => {
    const vector = await embed(`${law.title}\n${law.bodyEn}`);
    assertEmbedding(vector);
    return vector;
  }));
  const effectiveFrom = new Date("2026-12-23T00:00:00Z");
  await db.transaction(async (tx) => {
    for (const [index, law] of INITIAL_LAWS.entries()) {
      await tx.insert(clipcityLaws).values({ companyId, version: law.version, title: `${law.id} — ${law.title}`, bodyEn: law.bodyEn, embedding: lawVectors[index]!, effectiveFrom })
        .onConflictDoNothing({ target: [clipcityLaws.companyId, clipcityLaws.title, clipcityLaws.version] });
    }
    for (const rule of INITIAL_CITY_RULES) {
      await tx.insert(clipcityCityRules).values({ companyId, code: rule.id, version: rule.version, bodyEn: `${rule.id} — ${rule.bodyEn}`, effectiveFrom })
        .onConflictDoNothing({ target: [clipcityCityRules.companyId, clipcityCityRules.code, clipcityCityRules.version] });
    }
  });
}
