// Uso (vedi LEGGIMI.md):
//   esporta --company <uuid> --out <dir nel polmone> [--max-issue N] [--pagina N] [--max-storico N]
//       sorgente da CAMPIONE_SORGENTE_DATABASE_URL (mai stampata); sola lettura.
//   importa --in <file.json> [--applica-successive]
//       destinazione da CAMPIONE_DESTINAZIONE_DATABASE_URL: database VUOTO e isolato.
// Nei log: solo casi, criteri, conteggi e classi di lunghezza. Mai ID, testi o URL.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { CasoNonReperibile, costruisciCampione, LIMITI_PREDEFINITI, type Limiti } from "./campione.js";
import { importaCampione, validaCampione } from "./importa.js";
import { conSorgenteInSolaLettura, erroreSicuro } from "./sorgente.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argomento(argv: string[], nome: string): string | undefined {
  const i = argv.indexOf(nome);
  return i >= 0 ? argv[i + 1] : undefined;
}

function intero(argv: string[], nome: string, predefinito: number, massimo: number): number {
  const v = argomento(argv, nome);
  if (v === undefined) return predefinito;
  const n = Number.parseInt(v, 10);
  if (!Number.isInteger(n) || n < 1 || n > massimo) throw new Error(`${nome} deve essere tra 1 e ${massimo}`);
  return n;
}

export function cartellaNelPolmone(out: string, radice = process.env.CAMPIONE_POLMONE ?? "/home/agenzia/polmone"): string {
  const assoluta = resolve(out);
  const base = resolve(radice);
  if (assoluta !== base && !assoluta.startsWith(base + sep)) throw new Error("--out deve stare dentro il polmone");
  return assoluta;
}

async function esporta(argv: string[]): Promise<number> {
  const url = process.env.CAMPIONE_SORGENTE_DATABASE_URL;
  if (!url) throw new Error("manca CAMPIONE_SORGENTE_DATABASE_URL (utente DB in sola lettura)");
  const companyId = argomento(argv, "--company");
  if (!companyId || !UUID_RE.test(companyId)) throw new Error("--company <uuid> obbligatorio");
  const out = cartellaNelPolmone(argomento(argv, "--out") ?? "");
  const limiti: Limiti = {
    pagina: intero(argv, "--pagina", LIMITI_PREDEFINITI.pagina, 500),
    maxIssue: intero(argv, "--max-issue", LIMITI_PREDEFINITI.maxIssue, 10_000),
    maxAttivitaPerPagina: intero(argv, "--max-attivita-pagina", LIMITI_PREDEFINITI.maxAttivitaPerPagina, 10_000),
    maxStoricoPerIssue: intero(argv, "--max-storico", LIMITI_PREDEFINITI.maxStoricoPerIssue, 5_000),
  };
  console.log(`limiti: ${JSON.stringify(limiti)}`);
  try {
    const campione = await conSorgenteInSolaLettura(url, (tx) => costruisciCampione(tx, companyId, limiti));
    await mkdir(out, { recursive: true, mode: 0o700 });
    const file = resolve(out, `campione-0418-${campione.creato_il.replace(/[:.]/g, "-")}.json`);
    await writeFile(file, JSON.stringify(campione, null, 2), { mode: 0o600, flag: "wx" });
    await chmod(file, 0o600);
    console.log(`scansione: ${JSON.stringify(campione.scansione)}`);
    for (const c of campione.casi) console.log(`caso ${c.caso} ${c.codice}: S${c.caso} — ${c.criterio} — ${JSON.stringify(c.fatti)}`);
    console.log(`storico: ${campione.completezza_storico.map((s, i) => `S${i + 1} ${s.righe_esportate}/${s.righe_nel_sorgente}`).join(", ")}`);
    console.log(`attese 0418: ${JSON.stringify(campione.attese_0418)}`);
    console.log(`file scritto: ${file}`);
    return 0;
  } catch (err) {
    if (err instanceof CasoNonReperibile) {
      console.error(`DIAGNOSI: ${err.message}`);
      console.error(JSON.stringify(err.diagnosi));
      return 2;
    }
    throw err;
  }
}

async function importa(argv: string[]): Promise<number> {
  const url = process.env.CAMPIONE_DESTINAZIONE_DATABASE_URL;
  if (!url) throw new Error("manca CAMPIONE_DESTINAZIONE_DATABASE_URL (database vuoto e isolato)");
  for (const altro of [process.env.CAMPIONE_SORGENTE_DATABASE_URL, process.env.DATABASE_URL]) {
    if (altro && altro === url) throw new Error("la destinazione coincide con un database operativo: mi fermo");
  }
  const file = argomento(argv, "--in");
  if (!file) throw new Error("--in <file.json> obbligatorio");
  const campione = validaCampione(JSON.parse(await readFile(file, "utf8")));
  const esito = await importaCampione(url, campione, { applicaSuccessive: argv.includes("--applica-successive") });
  console.log(JSON.stringify(esito, null, 2));
  return esito.coerente === false ? 1 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const [comando, ...resto] = argv;
  try {
    if (comando === "esporta") return await esporta(resto);
    if (comando === "importa") return await importa(resto);
    console.error("uso: cli.ts esporta|importa ... (vedi LEGGIMI.md)");
    return 64;
  } catch (err) {
    console.error(`ERRORE: ${erroreSicuro(err)}`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
