import { useState } from "react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { verificaLineDiff } from "@paperclipai/shared";
import { approvalsApi } from "../api/approvals";
import { issueUrl, cn } from "../lib/utils";

// Richiesta di modifica della Verifica (AGE-6372): il board la vede solo se è indirizzata a lui;
// la decisione passa dall'endpoint dedicato con motivazione, mai da approve/reject generici.

const MIN_MOTIVAZIONE_CHARS = 30;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function VerificationChangeApproval({
  approvalId,
  status,
  payload,
  canDecide = true,
  onDecided,
}: {
  approvalId: string;
  status: string;
  payload: Record<string, unknown> | null;
  /** Falso quando la richiesta è indirizzata a un agente: la decide lui, non il board. */
  canDecide?: boolean;
  onDecided?: () => void;
}) {
  const issueId = text(payload?.issueId);
  const identifier = text(payload?.issueIdentifier) || issueId;
  const attuale = text(payload?.attuale);
  const proposta = text(payload?.proposta);
  const motivo = text(payload?.motivo);
  const diff = verificaLineDiff(attuale, proposta);
  const open = canDecide && (status === "pending" || status === "revision_requested");
  const indicated = payload?.approvatoreIndicato as { nome?: unknown } | null | undefined;

  const [motivazione, setMotivazione] = useState("");
  const [sending, setSending] = useState<"approva" | "respingi" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canSend = issueId.length > 0 && motivazione.trim().length >= MIN_MOTIVAZIONE_CHARS && sending === null;

  async function decide(decisione: "approva" | "respingi") {
    setSending(decisione);
    setError(null);
    try {
      await approvalsApi.decideVerificationChange(issueId, approvalId, { decisione, motivazione: motivazione.trim() });
      onDecided?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>Task</span>
        {issueId ? (
          <Link to={issueUrl({ id: issueId, identifier: identifier || null })} className="font-medium text-foreground underline">
            {identifier}
          </Link>
        ) : (
          <span>sconosciuto</span>
        )}
      </div>
      <div>
        <div className="text-xs font-medium text-foreground">Motivo</div>
        <p className="whitespace-pre-wrap break-words text-muted-foreground">{motivo}</p>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">Verifica attuale</div>
          {/* AGE-6934: attuale è null quando il task non ha ancora una Verifica canonica (prima scrittura). */}
          <pre data-testid="verifica-attuale" className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 p-2 text-xs">{payload?.attuale === null ? "(nessuna: è la prima scrittura)" : attuale}</pre>
        </div>
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">Proposta</div>
          <pre data-testid="verifica-proposta" className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 p-2 text-xs">{proposta}</pre>
        </div>
      </div>
      <div>
        <div className="text-xs font-medium text-foreground">Differenza</div>
        <div className="max-w-full overflow-x-auto rounded-md border border-border/60 p-2 font-mono text-xs">
          {diff.map((line, index) => (
            <div
              key={index}
              data-diff={line.kind}
              className={cn(
                "whitespace-pre-wrap break-words",
                line.kind === "tolta" && "bg-red-500/10 text-red-700 line-through dark:text-red-400",
                line.kind === "aggiunta" && "bg-green-500/10 text-green-700 dark:text-green-400",
                line.kind === "uguale" && "text-muted-foreground",
              )}
            >
              {line.kind === "tolta" ? "− " : line.kind === "aggiunta" ? "+ " : "  "}
              {line.text}
            </div>
          ))}
        </div>
      </div>
      {!canDecide && indicated ? (
        <p className="text-xs text-muted-foreground">
          La decide l'approvatore indicato: {text(indicated.nome) || "agente"}.
        </p>
      ) : null}
      {open ? (
        <div className="space-y-2 border-t border-border/60 pt-3">
          <label className="block text-xs font-medium text-foreground" htmlFor={`motivazione-${approvalId}`}>
            Motivazione della decisione (almeno {MIN_MOTIVAZIONE_CHARS} caratteri)
          </label>
          <textarea
            id={`motivazione-${approvalId}`}
            className="min-h-20 w-full rounded-md border border-border/70 bg-background p-2 text-sm"
            value={motivazione}
            onChange={(event) => setMotivazione(event.target.value)}
          />
          {error ? <p className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              data-testid="verifica-approva"
              className="bg-green-700 text-white hover:bg-green-600"
              disabled={!canSend}
              onClick={() => void decide("approva")}
            >
              {sending === "approva" ? "Invio..." : "Approva modifica"}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              data-testid="verifica-respingi"
              disabled={!canSend}
              onClick={() => void decide("respingi")}
            >
              {sending === "respingi" ? "Invio..." : "Respingi modifica"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
