// Verifica separata (AGE-5951): nel task la Verifica si mostra a parte e non è nella descrizione modificabile.
// Il server la tiene anche in fondo alla descrizione salvata e la rimette uguale quando si salva una descrizione
// senza la sezione; qui la si toglie solo dalla vista e dall'editor. Stesse regole di parseVerifica() del server.
const HEADING_RE = /^ {0,3}##[ \t]+verifica[ \t]*#*[ \t]*$/i;
const H1_H2_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

export type IssueVerificaField = { testo: string; fonte: "tabella" | "descrizione" } | null | undefined;

export function splitIssueVerifica(
  description: string | null | undefined,
  verifica?: IssueVerificaField,
): { body: string; testo: string | null } {
  const lines = (description ?? "").replace(/\r\n?/g, "\n").split("\n");
  let start = -1;
  let end = -1;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (start === -1 && HEADING_RE.test(line)) {
      start = i;
      continue;
    }
    if (start !== -1 && H1_H2_RE.test(line)) {
      end = i;
      break;
    }
  }
  if (start === -1) return { body: description ?? "", testo: verifica?.testo ?? null };
  if (end === -1) end = lines.length;
  const section = lines.slice(start + 1, end).join("\n").trim();
  const body = [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { body, testo: verifica?.testo ?? section };
}
