import fs from "node:fs";
import path from "node:path";

/** Ceiling of a project card, about 400 tokens at 2.8 characters per token. Over it the card is cut and points to its file. */
export const MAX_PROJECT_CARD_CHARS = 1100;

/**
 * AGE-5957: the prompt of an agent is common rules + competence (role + procedures) + the card of the PROJECT of the task.
 * `dir` holds `progetti.json` ({ progetti: { "<Paperclip project id>": "<slug>" }, nomi: { "<id>": "<name>" } }) and `<slug>.md`.
 * A task without a project, an unknown project id, a missing file or an unreadable directory: no card, never an error.
 */
export function loadProjectCard(projectId: string | null | undefined, dir: string | null | undefined): string {
  if (!projectId || !dir) return "";
  try {
    const map = JSON.parse(fs.readFileSync(path.join(dir, "progetti.json"), "utf8"))?.progetti as Record<string, unknown> | undefined;
    const slug = map?.[projectId];
    if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) return "";
    const file = path.join(dir, `${slug}.md`);
    const card = fs.readFileSync(file, "utf8").trim();
    if (card.length <= MAX_PROJECT_CARD_CHARS) return card;
    return `${card.slice(0, MAX_PROJECT_CARD_CHARS)}\n[scheda troncata: il resto è in ${file}]`;
  } catch {
    return "";
  }
}

/** Path of the card file of a project (for the pointer that replaces the card when the prompt is over budget). */
export function projectCardFile(projectId: string | null | undefined, dir: string | null | undefined): string {
  if (!projectId || !dir) return "";
  try {
    const slug = JSON.parse(fs.readFileSync(path.join(dir, "progetti.json"), "utf8"))?.progetti?.[projectId];
    return typeof slug === "string" && /^[a-z0-9][a-z0-9-]*$/.test(slug) ? path.join(dir, `${slug}.md`) : "";
  } catch {
    return "";
  }
}

/** opencode_local composes its own budgeted prompt (card from the context); every other adapter gets the card inside the task markdown. */
export function projectCardRoute(adapterType: string): "context" | "markdown" {
  return adapterType === "opencode_local" ? "context" : "markdown";
}
