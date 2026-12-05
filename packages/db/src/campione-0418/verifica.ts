// Lettura della sezione «## Verifica» identica a verifica.estrai_sezione() della migrazione 0418
// (0335 su develop) e a parseVerifica() del server: serve a classificare i task del campione
// e a calcolare le attese della migrazione sul campione importato.

const HEADING_RE = /^ {0,3}##[ \t]+verifica[ \t]*#*[ \t]*$/i;
const H1_H2_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

export type LetturaVerifica = {
  /** sezioni «## Verifica» fuori dai blocchi di codice */
  sezioni: number;
  /** testo della prima sezione come lo copia la migrazione; null se non c'è */
  testo: string | null;
  /** intestazioni «## Verifica» dentro blocchi di codice (la migrazione le ignora) */
  intestazioniInCodice: number;
};

export function isVerificaHeading(line: string): boolean {
  return HEADING_RE.test(line);
}

export function leggiVerifica(descrizione: string | null | undefined): LetturaVerifica {
  const righe = (descrizione ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let sezioni = 0;
  let intestazioniInCodice = 0;
  let recinto: string | null = null;
  let inizio = -1;
  let fine = -1;
  for (let i = 0; i < righe.length; i += 1) {
    const riga = righe[i]!;
    const fence = FENCE_RE.exec(riga);
    if (fence) {
      const marcatore = fence[1]![0]!;
      if (recinto === null) recinto = marcatore;
      else if (recinto === marcatore) recinto = null;
      continue;
    }
    if (recinto !== null) {
      if (HEADING_RE.test(riga)) intestazioniInCodice += 1;
      continue;
    }
    if (HEADING_RE.test(riga)) {
      sezioni += 1;
      if (inizio < 0) inizio = i;
      else if (fine < 0) fine = i;
      continue;
    }
    if (inizio >= 0 && fine < 0 && H1_H2_RE.test(riga)) fine = i;
  }
  if (inizio < 0) return { sezioni, testo: null, intestazioniInCodice };
  if (fine < 0) fine = righe.length;
  const testo = righe
    .slice(inizio + 1, fine)
    .map((r) => r.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/^[\s﻿]+|[\s﻿]+$/g, "");
  return { sezioni, testo, intestazioniInCodice };
}

export const STATI_CHIUSI = new Set(["done", "cancelled"]);
