// Connessione al DB sorgente in sola lettura, su due livelli indipendenti:
// 1) parametro di avvio default_transaction_read_only=on per tutta la sessione;
// 2) ogni lettura dentro una transazione READ ONLY + REPEATABLE READ (istantanea coerente).
// Prima di leggere qualsiasi dato si controlla che il server confermi transaction_read_only = on.
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../schema/index.js";

export const APPLICATION_NAME_CAMPIONE = "paperclip-campione-0418";

export type LettoreSolaLettura = ReturnType<typeof drizzle<typeof schema>>;

export async function conSorgenteInSolaLettura<T>(
  url: string,
  azione: (tx: LettoreSolaLettura) => Promise<T>,
): Promise<T> {
  const client = postgres(url, {
    max: 1,
    idle_timeout: 5,
    connect_timeout: 15,
    prepare: false,
    onnotice: () => {},
    connection: { application_name: APPLICATION_NAME_CAMPIONE, default_transaction_read_only: "on" } as Record<string, string>,
  });
  const db = drizzle(client, { schema });
  try {
    return await db.transaction(async (tx) => {
      const righe = await tx.execute<{ transaction_read_only: string }>(sql`show transaction_read_only`);
      const stato = (righe as unknown as { transaction_read_only: string }[])[0]?.transaction_read_only;
      if (stato !== "on") throw new Error("la connessione sorgente non risulta in sola lettura: mi fermo");
      return azione(tx as unknown as LettoreSolaLettura);
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  } finally {
    await client.end({ timeout: 1 });
  }
}

/** Messaggio d'errore senza URL, host, utenti o password: solo codice e testo generico. */
export function erroreSicuro(err: unknown): string {
  const e = err as { code?: string; message?: string };
  const msg = (e?.message ?? String(err))
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "<url>")
    .replace(/password[^,;\s]*/gi, "<redatto>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>");
  return e?.code ? `${e.code}: ${msg}` : msg;
}
