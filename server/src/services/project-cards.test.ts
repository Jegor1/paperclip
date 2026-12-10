import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProjectCard, MAX_PROJECT_CARD_CHARS } from "./project-cards.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_ROTTO = "33333333-3333-4333-8333-333333333333";
const ID_STRANO = "44444444-4444-4444-8444-444444444444";
const ID_GRANDE = "55555555-5555-4555-8555-555555555555";

describe("project cards by project id (AGE-5957: prompts specific to the project of the task)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "schede-"));
    fs.writeFileSync(path.join(dir, "progetti.json"), JSON.stringify({ progetti: { [ID_A]: "a", [ID_B]: "b", [ID_ROTTO]: "manca", [ID_STRANO]: "../fuori", [ID_GRANDE]: "grande" }, nomi: { [ID_A]: "Progetto A" } }));
    fs.writeFileSync(path.join(dir, "a.md"), "# Scheda progetto: A\n- Repo: X\n");
    fs.writeFileSync(path.join(dir, "b.md"), "# Scheda progetto: B\n- Repo: Y\n");
    fs.writeFileSync(path.join(dir, "grande.md"), "# Scheda progetto: GRANDE\n" + "- riga lunga lunga lunga lunga\n".repeat(200));
    fs.writeFileSync(path.join(dir, "fuori.md"), "NON DEVE USCIRE");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a task of a project gets its own card and no other", () => {
    expect(loadProjectCard(ID_A, dir)).toContain("Scheda progetto: A");
    expect(loadProjectCard(ID_A, dir)).not.toContain("Scheda progetto: B");
    expect(loadProjectCard(ID_B, dir)).toContain("Scheda progetto: B");
  });

  it("a task without a project gets no card", () => {
    expect(loadProjectCard(null, dir)).toBe("");
    expect(loadProjectCard(undefined, dir)).toBe("");
    expect(loadProjectCard("", dir)).toBe("");
  });

  it("an unknown id, a missing file, a path-like slug, a broken directory or a broken map never throw and get nothing", () => {
    expect(loadProjectCard(ID_ROTTO, dir)).toBe("");
    expect(loadProjectCard("99999999-9999-4999-8999-999999999999", dir)).toBe("");
    expect(loadProjectCard(ID_STRANO, dir)).toBe("");
    expect(loadProjectCard(ID_A, path.join(dir, "non-esiste"))).toBe("");
    expect(loadProjectCard(ID_A, null)).toBe("");
    fs.writeFileSync(path.join(dir, "progetti.json"), "{non è json");
    expect(loadProjectCard(ID_A, dir)).toBe("");
  });

  it("a card over the ceiling is cut in code and replaced by a pointer to its file", () => {
    const g = loadProjectCard(ID_GRANDE, dir);
    expect(g.length).toBeLessThan(MAX_PROJECT_CARD_CHARS + 200);
    expect(g).toContain("GRANDE");
    expect(g).toContain(path.join(dir, "grande.md"));
    expect(g).toContain("scheda troncata");
  });
});

import { buildPaperclipTaskMarkdown } from "./heartbeat/task-markdown.js";
import { selectPaperclipPromptSections } from "@paperclipai/adapter-utils/server-utils";
import { projectCardRoute } from "./project-cards.js";

describe("project card reaches every adapter (AGE-5957 review 6)", () => {
  const scheda = "# Scheda progetto: PROVA\n- Repo: X";
  it("opencode_local takes it from the context (budgeted); claude_local, codex_local and every other adapter get it in the task markdown", () => {
    expect(projectCardRoute("opencode_local")).toBe("context");
    for (const a of ["claude_local", "codex_local", "gemini_local", "cursor_local", "pi_local"]) expect(projectCardRoute(a)).toBe("markdown");
  });

  it("for an agent on claude_local and one on codex_local the prompt sections carry the card; without a card, nothing", () => {
    for (const adapterType of ["claude_local", "codex_local"]) {
      const via = projectCardRoute(adapterType);
      const md = buildPaperclipTaskMarkdown({ issue: { id: "t", identifier: "T-1", title: "T", description: "breve" }, projectCard: via === "markdown" ? scheda : null })!;
      const { taskContextNote } = selectPaperclipPromptSections({ paperclipTaskMarkdown: md }, { resumedSession: false, includeCommunicationGuidance: false });
      expect(taskContextNote, adapterType).toContain("Scheda progetto: PROVA");
      const senza = buildPaperclipTaskMarkdown({ issue: { id: "t", identifier: "T-1", title: "T", description: "breve" }, projectCard: null })!;
      expect(selectPaperclipPromptSections({ paperclipTaskMarkdown: senza }, { resumedSession: false, includeCommunicationGuidance: false }).taskContextNote, adapterType).not.toContain("Scheda progetto");
    }
  });
});
