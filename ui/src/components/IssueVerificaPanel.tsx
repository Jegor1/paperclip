import { ShieldCheck } from "lucide-react";
import { MarkdownBody } from "./MarkdownBody";

/** Verifica del task (AGE-5951): solo lettura, separata dalla descrizione. */
export function IssueVerificaPanel({ testo }: { testo: string | null }) {
  if (!testo) return null;
  return (
    <section
      className="rounded-lg border border-border bg-muted/30 px-3 py-2"
      data-testid="issue-verifica"
      aria-label="Verifica"
    >
      <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
        Verifica
        <span className="font-normal">· immutabile, si cambia solo con una richiesta approvata</span>
      </div>
      <MarkdownBody className="text-sm">{testo}</MarkdownBody>
    </section>
  );
}
