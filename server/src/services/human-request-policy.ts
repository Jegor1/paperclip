// AGE-8349 (AGE-8326, contract point 2): before a formal request reaches the
// human supervisor it must be a matter reserved to him (R1–R9, decisioni.md).
// Commands, secrets, manual connections and tests are never his: they are
// refused with the owner who handles them, citing the rules.

export const JEGOR_RESERVED_MATTERS = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9"] as const;

export type ForbiddenHumanRequestCategory = "command" | "secret" | "manual_connection" | "test";
export type HumanRequestRefusalCategory = ForbiddenHumanRequestCategory | "not_reserved";

export type HumanRequestPolicyInput = {
  decisionKind: string;
  action: string;
  title: string;
  prompt: string;
  detailsMarkdown?: string | null;
};

export type HumanRequestPolicyVerdict =
  | { ok: true }
  | {
      ok: false;
      category: HumanRequestRefusalCategory;
      destination: string;
      rule: string;
      message: string;
    };

const RULES: Record<HumanRequestRefusalCategory, { label: string; destination: string; rule: string }> = {
  command: {
    label: "comando o permesso tecnico",
    destination: "IT",
    rule: "richieste-jegor.md: a Jegor solo materie R1–R9, mai comandi o permessi tecnici da eseguire (l'IT installa e configura); decisioni.md: R1–R9",
  },
  secret: {
    label: "secret, token o credenziale",
    destination: "Sicurezza",
    rule: "richieste-jegor.md: «Secret, token generati, rotazioni … non li chiedi a Jegor: apri un task assegnato all'agente Sicurezza»; decisioni.md: non è una materia R1–R9",
  },
  manual_connection: {
    label: "collegamento o login manuale",
    destination: "IT",
    rule: "richieste-jegor.md: nessun copia-incolla o passo manuale per Jegor, i collegamenti hanno il bottone «Collega» e il login dei motori lo fa l'IT; decisioni.md: non è una materia R1–R9",
  },
  test: {
    label: "test o collaudo",
    destination: "CTO",
    rule: "richieste-jegor.md: i test non si chiedono a Jegor, il blocco va al lead e sopra al CTO; decisioni.md: non è una materia R1–R9",
  },
  not_reserved: {
    label: "materia non riservata",
    destination: "agente o livello superiore della catena (decisioni.md)",
    rule: "richieste-jegor.md: a Jegor arrivano solo le materie riservate con marcatore R<n>; decisioni.md: materie R1–R9",
  },
};

const KIND_ALIASES: Record<string, ForbiddenHumanRequestCategory> = {
  command: "command",
  comando: "command",
  comandi: "command",
  permesso_tecnico: "command",
  technical_permission: "command",
  secret: "secret",
  token: "secret",
  credential: "secret",
  credenziale: "secret",
  manual_connection: "manual_connection",
  collegamento: "manual_connection",
  collegamento_manuale: "manual_connection",
  connection: "manual_connection",
  login: "manual_connection",
  test: "test",
  collaudo: "test",
  testing: "test",
};

// Conservative content signals: the declared matter stays the main criterion,
// these catch a forbidden ask dressed as an R-matter.
const CONTENT_SIGNALS: Array<[ForbiddenHumanRequestCategory, RegExp[]]> = [
  ["secret", [
    /\b(secrets?|tokens?|api[ _-]?keys?|chiavi? (api|segret\w*)|password|credenzial\w*|rotazion\w* (della|del|di)? ?(chiave|token|secret))\b/,
  ]],
  ["command", [
    /```/,
    /`[^`]*\b(ssh|sudo|bash|curl|psql|systemctl|docker|pnpm|npm|git)\b[^`]*`/,
    /\b(esegu\w*|lanci\w*|incoll\w*|run)\b[^.\n]{0,40}\b(comand\w*|script|terminal\w*)\b/,
    /\b(sul|nel|dal|da) terminale\b/,
    /\b(sudo|chmod|chown)\b/,
    /\bpermess\w* tecnic\w*\b/,
  ]],
  ["manual_connection", [
    /\bcollegament\w* manual\w*\b/,
    /\b(colleg\w*|connett\w*|conness\w*)\b[^.\n]{0,40}\b(a mano|manualmente)\b/,
    /\b(fai|fare|effettu\w*|esegui)\b[^.\n]{0,12}\blogin\b/,
    /\blogin\b[^.\n]{0,30}\b(anthropic|openai|claude|codex|gemini)\b/,
    /\boauth\b/,
  ]],
  ["test", [
    /\b(testa|testare|testarla|testarlo|testala|testalo|tests?|testing|collaud\w*)\b/,
    /\bprova(re)?\b[^.\n]{0,20}\b(l'app|app|la build|build|il sito|sito|se funziona)\b/,
    /\bverific\w* (che|se) funzion\w*/,
  ]],
];

function normalize(text: string) {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function refuse(category: HumanRequestRefusalCategory): HumanRequestPolicyVerdict {
  const rule = RULES[category];
  return {
    ok: false,
    category,
    destination: rule.destination,
    rule: rule.rule,
    message: `Richiesta non per Jegor (${rule.label}): va a ${rule.destination}. Regola: ${rule.rule}`,
  };
}

export function classifyHumanRequest(input: HumanRequestPolicyInput): HumanRequestPolicyVerdict {
  const kind = normalize(input.decisionKind.trim()).replace(/[\s-]+/g, "_");
  const aliased = KIND_ALIASES[kind];
  if (aliased) return refuse(aliased);

  const text = normalize([input.action, input.title, input.prompt, input.detailsMarkdown ?? ""].join("\n"));
  for (const [category, patterns] of CONTENT_SIGNALS) {
    if (patterns.some((pattern) => pattern.test(text))) return refuse(category);
  }

  if (!(JEGOR_RESERVED_MATTERS as readonly string[]).includes(kind.toUpperCase())) return refuse("not_reserved");
  return { ok: true };
}

export function normalizeReservedMatter(decisionKind: string) {
  return decisionKind.trim().toUpperCase();
}
