import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

// The ledger guarantees live in Postgres triggers: without a database this suite proves nothing,
// so it fails instead of skipping (a skipped run would exit 0 with a broken trigger).
if (!support.supported) {
  describe("clipcity_ledger is append-only", () => {
    it("needs a running embedded Postgres", () => {
      throw new Error(`embedded Postgres unavailable, ledger tests not run: ${support.reason ?? "unknown reason"}`);
    });
  });
}

describe.runIf(support.supported)("clipcity_ledger is append-only", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sql: postgres.Sql;
  const companyId = randomUUID();
  const accountId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-ledger-");
    sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'City ledger', 'CLG')`;
    await sql`INSERT INTO clipcity_accounts (id, company_id, kind) VALUES (${accountId}, ${companyId}, 'bank')`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await sql?.end();
    await database?.cleanup();
  });

  const insertMovement = (sourceRef: string, amount: number | string = 100) => sql`
    INSERT INTO clipcity_ledger (company_id, account_id, kind, amount_coins, applied, period, source_ref, description)
    VALUES (${companyId}, ${accountId}, 'salary', ${amount}, true, '2026-12', ${sourceRef}, 'December salary')
    ON CONFLICT (kind, source_ref) DO NOTHING
    RETURNING id`;

  it("accepts inserts and rejects UPDATE", async () => {
    const [row] = await insertMovement("salary:2026-12:a");
    expect(row?.id).toBeTruthy();
    await expect(sql`UPDATE clipcity_ledger SET amount_coins = 1 WHERE id = ${row!.id}`).rejects.toThrow(/append-only/);
    const [after] = await sql`SELECT amount_coins FROM clipcity_ledger WHERE id = ${row!.id}`;
    expect(after?.amount_coins).toBe(100);
  });

  it("rejects DELETE", async () => {
    const [row] = await insertMovement("salary:2026-12:b");
    await expect(sql`DELETE FROM clipcity_ledger WHERE id = ${row!.id}`).rejects.toThrow(/append-only/);
    const rows = await sql`SELECT id FROM clipcity_ledger WHERE id = ${row!.id}`;
    expect(rows).toHaveLength(1);
  });

  it("is idempotent on (kind, source_ref)", async () => {
    const first = await insertMovement("salary:2026-12:c");
    const second = await insertMovement("salary:2026-12:c");
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    await expect(sql`
      INSERT INTO clipcity_ledger (company_id, account_id, kind, amount_coins, applied, period, source_ref, description)
      VALUES (${companyId}, ${accountId}, 'salary', 5, true, '2026-12', 'salary:2026-12:c', 'duplicate')`).rejects.toThrow(/duplicate key/);
  });

  it("stores amounts as integers only", async () => {
    const [column] = await sql`
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'clipcity_ledger' AND column_name = 'amount_coins'`;
    expect(column?.data_type).toBe("integer");
    await expect(insertMovement("salary:2026-12:d", "1.5")).rejects.toThrow(/integer/);
    const [negative] = await insertMovement("fine:2026-12:e", -40);
    expect(negative?.id).toBeTruthy();
  });

  it("rejects an unknown movement kind and a malformed period", async () => {
    await expect(sql`
      INSERT INTO clipcity_ledger (company_id, account_id, kind, amount_coins, applied, period, source_ref, description)
      VALUES (${companyId}, ${accountId}, 'exchange', 1, true, '2026-12', 'x:1', 'no')`).rejects.toThrow(/check constraint/);
    await expect(sql`
      INSERT INTO clipcity_ledger (company_id, account_id, kind, amount_coins, applied, period, source_ref, description)
      VALUES (${companyId}, ${accountId}, 'salary', 1, true, '2026-13', 'x:2', 'no')`).rejects.toThrow(/check constraint/);
  });

  // Runs last: it empties the tables. TRUNCATE is never issued by the application; it stays
  // allowed for admin/test cleanup (0598), including `TRUNCATE companies ... CASCADE`, while
  // row-level UPDATE and DELETE remain rejected afterwards.
  it("allows TRUNCATE (also cascading from companies) and keeps rejecting UPDATE and DELETE", async () => {
    await insertMovement("salary:2026-12:f");
    await sql`TRUNCATE TABLE companies RESTART IDENTITY CASCADE`;
    expect(await sql`SELECT id FROM clipcity_ledger`).toHaveLength(0);

    await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'City ledger', 'CLG')`;
    await sql`INSERT INTO clipcity_accounts (id, company_id, kind) VALUES (${accountId}, ${companyId}, 'bank')`;
    const [row] = await insertMovement("salary:2026-12:g");
    expect(row?.id).toBeTruthy();
    await expect(sql`UPDATE clipcity_ledger SET amount_coins = 1 WHERE id = ${row!.id}`).rejects.toThrow(/append-only: UPDATE/);
    await expect(sql`DELETE FROM clipcity_ledger WHERE id = ${row!.id}`).rejects.toThrow(/append-only: DELETE/);
    const [after] = await sql`SELECT amount_coins FROM clipcity_ledger WHERE id = ${row!.id}`;
    expect(after?.amount_coins).toBe(100);

    await sql`TRUNCATE clipcity_ledger`;
    expect(await sql`SELECT id FROM clipcity_ledger`).toHaveLength(0);
  });
});
