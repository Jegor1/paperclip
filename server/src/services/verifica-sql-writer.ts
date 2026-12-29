import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { normalizeVerificaText } from "./issue-verification.js";
import { assertApprovedChange } from "./verifica-approval-check.js";
import type { VerificaWriter } from "./verifica-store.js";

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  return ((result as { rows?: unknown[] } | null)?.rows ?? []) as Array<Record<string, unknown>>;
}

/** Called only by the dedicated daemon, which owns the crea-task database connection. */
export function createSqlVerificaWriter(writerDb: Db): VerificaWriter {
  return {
    async insert(input) {
      const testo = normalizeVerificaText(input.testo);
      const result = await writerDb.execute(sql`
        insert into verifica.issue_verifiche (issue_id, company_id, testo, origine, scritta_per_agente_id, scritta_per_utente_id)
        values (${input.issueId}, ${input.companyId}, ${testo}, 'crea-task',
          ${input.agentId ?? null}, ${input.userId ?? null})
        on conflict (issue_id) do nothing
        returning issue_id`);
      if (rowsOf(result).length > 0) return "scritta";
      const existing = rowsOf(await writerDb.execute(sql`
        select testo, company_id from verifica.issue_verifiche where issue_id = ${input.issueId}`))[0];
      if (!existing) throw new Error(`Verifica di ${input.issueId}: conflitto senza riga`);
      return String(existing.company_id) === input.companyId && normalizeVerificaText(String(existing.testo)) === testo
        ? "uguale" : "diversa";
    },
    async updateApproved(input) {
      await assertApprovedChange(writerDb, input);
      const result = await writerDb.execute(sql`
        update verifica.issue_verifiche
        set testo = ${normalizeVerificaText(input.testo)}, origine = 'modifica-approvata', approvazione_id = ${input.approvalId}
        where issue_id = ${input.issueId}
        returning issue_id`);
      if (rowsOf(result).length === 0) throw new Error(`Verifica di ${input.issueId} non trovata`);
    },
  };
}
