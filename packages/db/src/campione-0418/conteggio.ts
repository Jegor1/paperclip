// AGE-7772: una sola lettura paginata delle issue di una company tramite il ruolo sorgente read-only.
import { and, desc, eq, lt, or } from "drizzle-orm";
import { issues } from "../schema/issues.js";
import { leggiVerifica, STATI_CHIUSI } from "./verifica.js";
import { conSorgenteInSolaLettura, erroreSicuro } from "./sorgente.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGINA = 200;
const MAX_ISSUE = 10_000;

async function main(): Promise<void> {
  const companyId = process.argv[2];
  const url = process.env.CAMPIONE_SORGENTE_DATABASE_URL;
  if (!companyId || !UUID_RE.test(companyId) || !url) {
    throw new Error("uso: campione-0418-env tsx conteggio.ts <company-uuid>");
  }
  const risultato = await conSorgenteInSolaLettura(url, async (db) => {
    const casi = {
      2: [] as string[],
      3: [] as string[],
      4: [] as string[],
    };
    let issueLette = 0;
    let pagine = 0;
    let cursore: { createdAt: Date; id: string } | null = null;
    while (issueLette < MAX_ISSUE) {
      const limite = Math.min(PAGINA, MAX_ISSUE - issueLette);
      const filtro = cursore
        ? and(eq(issues.companyId, companyId), or(lt(issues.createdAt, cursore.createdAt),
          and(eq(issues.createdAt, cursore.createdAt), lt(issues.id, cursore.id))))
        : eq(issues.companyId, companyId);
      const righe: { id: string; status: string; description: string | null; createdAt: Date }[] = await db
        .select({ id: issues.id, status: issues.status, description: issues.description, createdAt: issues.createdAt })
        .from(issues).where(filtro).orderBy(desc(issues.createdAt), desc(issues.id)).limit(limite);
      pagine += 1;
      issueLette += righe.length;
      for (const r of righe) {
        if (STATI_CHIUSI.has(r.status)) continue;
        const { sezioni, testo, intestazioniInCodice } = leggiVerifica(r.description);
        if (sezioni >= 2) casi[2].push(r.id);
        if (sezioni >= 1 && testo === "") casi[3].push(r.id);
        if (sezioni === 0 && intestazioniInCodice >= 1) casi[4].push(r.id);
      }
      if (righe.length === 0 || righe.length < limite) break;
      const ultima = righe[righe.length - 1]!;
      cursore = { createdAt: ultima.createdAt, id: ultima.id };
    }
    return { companyId, perimetro: "issue aperte della sola company indicata", issueLette, pagine,
      limiteMassimo: MAX_ISSUE, pagina: PAGINA, casi };
  });
  console.log(JSON.stringify(risultato));
}

main().catch((err) => { console.error(`ERRORE: ${erroreSicuro(err)}`); process.exitCode = 1; });
