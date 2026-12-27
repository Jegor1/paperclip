import { describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { clipcityLaws, clipcityCityRules, clipcityPrecedents } from "./schema/clipcity.js";

describe("FR-057 pgvector tables (T073)", () => {
  it("stores 1536-dimensional embeddings for versioned laws and final precedents, with city rules separate", () => {
    expect(getTableColumns(clipcityLaws).embedding.getSQLType()).toBe("vector(1536)");
    expect(getTableColumns(clipcityPrecedents).embedding.getSQLType()).toBe("vector(1536)");
    expect(getTableColumns(clipcityCityRules)).not.toHaveProperty("embedding");
    expect(getTableColumns(clipcityCityRules).code.getSQLType()).toBe("text");
  });
});
