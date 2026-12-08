import { describe, expect, it } from "vitest";
import { splitIssueVerifica } from "./issue-verifica";

const DESC = "Fai la cosa.\n\n## Verifica\n\n- versione.php risponde 0.4.8\n- il test X passa\n\n## Note\nniente";

describe("splitIssueVerifica (AGE-5951)", () => {
  it("toglie la sezione dalla descrizione modificabile e la restituisce a parte", () => {
    expect(splitIssueVerifica(DESC)).toEqual({
      body: "Fai la cosa.\n\n## Note\nniente",
      testo: "- versione.php risponde 0.4.8\n- il test X passa",
    });
  });

  it("il testo della tabella vince su quello della descrizione", () => {
    expect(splitIssueVerifica(DESC, { testo: "- autorevole", fonte: "tabella" }).testo).toBe("- autorevole");
    expect(splitIssueVerifica("Solo lavoro.", { testo: "- autorevole", fonte: "tabella" })).toEqual({
      body: "Solo lavoro.",
      testo: "- autorevole",
    });
  });

  it("ignora una «## Verifica» dentro un blocco di codice", () => {
    const desc = "Esempio:\n```\n## Verifica\n- finta\n```\n";
    expect(splitIssueVerifica(desc)).toEqual({ body: desc, testo: null });
  });
});
