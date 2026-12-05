// Richieste di modifica della Verifica (AGE-6372): quelle indirizzate a un agente approvatore
// non entrano nella coda del board; la decisione passa dall'endpoint dedicato con motivazione.

export const VERIFICATION_CHANGE_APPROVAL_TYPE = "verification_change";

export const OPEN_VERIFICATION_CHANGE_STATUSES = ["pending", "revision_requested"] as const;

export function isAgentAddressedVerificationChange(approval: {
  type: string;
  status: string;
  payload?: Record<string, unknown> | null;
}): boolean {
  if (approval.type !== VERIFICATION_CHANGE_APPROVAL_TYPE) return false;
  if (!(OPEN_VERIFICATION_CHANGE_STATUSES as readonly string[]).includes(approval.status)) return false;
  const indicated = approval.payload?.approvatoreIndicato;
  return typeof indicated === "object" && indicated !== null && !Array.isArray(indicated);
}

export type VerificaDiffLine = { kind: "uguale" | "tolta" | "aggiunta"; text: string };

/** Differenza per righe (LCS) tra la Verifica attuale e la proposta. */
export function verificaLineDiff(attuale: string, proposta: string): VerificaDiffLine[] {
  const a = attuale === "" ? [] : attuale.split("\n");
  const b = proposta === "" ? [] : proposta.split("\n");
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: VerificaDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "uguale", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ kind: "tolta", text: a[i++]! });
    } else {
      out.push({ kind: "aggiunta", text: b[j++]! });
    }
  }
  while (i < a.length) out.push({ kind: "tolta", text: a[i++]! });
  while (j < b.length) out.push({ kind: "aggiunta", text: b[j++]! });
  return out;
}
