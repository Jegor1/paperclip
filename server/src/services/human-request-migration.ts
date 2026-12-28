import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, issueComments, issueRelations, issues } from "@paperclipai/db";
import { classifyHumanRequest, JEGOR_RESERVED_MATTERS } from "./human-request-policy.js";
import { canonicalHumanRequestScope, sharedHumanRequestService } from "./shared-human-requests.js";
import { visibleIssueCondition } from "./issue-visibility.js";

// AGE-8350 (AGE-8326, contract point 5): one-off migration of the historical
// human requests (open tasks assigned to a user that agent tasks wait on).
// Lawful R1–R8 requests become shared interactions on the waiting agent tasks,
// keyed by their exact perimeter; everything else goes back to the competent
// agent; uncertain cases go to the CTO with audit, never to the human and never
// merged by similarity. Preview writes nothing; apply is idempotent.

export const HUMAN_REQUEST_MIGRATION_ACTION = "issue.human_request_migrated";
export const HISTORICAL_REQUEST_ACTION = "historical_request";

const CLOSED = ["done", "cancelled"];

export type MigrationDecision = "convert" | "reroute" | "uncertain" | "untouched";
export type MigrationDestination = "IT" | "Sicurezza" | "CTO" | "chain";
export type MigrationRoutes = Partial<Record<"IT" | "Sicurezza" | "CTO", string>>;

export type HistoricalClassification =
  | { decision: "convert"; matter: string; category: null; destination: null; reason: string }
  | {
      decision: "reroute" | "uncertain";
      matter: string | null;
      category: string;
      destination: MigrationDestination;
      reason: string;
    };

const MATTER_MARKER = /materia riservata:\s*(r\d+)/gi;
const TITLE_MATTER = /\[(r\d+)\]/gi;
const COMMITMENT_MARKER = /impegno di jegor/i;

function mattersOf(title: string, description: string) {
  const found = new Set<string>();
  for (const match of description.matchAll(MATTER_MARKER)) found.add(match[1]!.toUpperCase());
  for (const match of title.matchAll(TITLE_MATTER)) found.add(match[1]!.toUpperCase());
  return [...found];
}

/** Pure classification of one historical request (title + description). */
export function classifyHistoricalHumanRequest(input: { title: string; description: string | null }): HistoricalClassification {
  const title = input.title ?? "";
  const description = input.description ?? "";
  const matters = mattersOf(title, description);
  const uncertain = (category: string, reason: string, matter: string | null = null): HistoricalClassification => ({
    decision: "uncertain", matter, category, destination: "CTO", reason,
  });

  if (matters.length > 1) return uncertain("multiple_matters", `più materie dichiarate (${matters.join(", ")}): il perimetro non è univoco`);
  if (matters.length === 0 && COMMITMENT_MARKER.test(description)) {
    return uncertain("commitment", "«Impegno di Jegor» che blocca un agente: non è una richiesta formale R1–R8");
  }
  const matter = matters[0] ?? null;
  if (matter && !(JEGOR_RESERVED_MATTERS as readonly string[]).includes(matter)) {
    return uncertain("matter_outside_policy", `materia ${matter} fuori dal perimetro R1–R8 della policy (AGE-8349)`, matter);
  }

  const verdict = classifyHumanRequest({ decisionKind: matter ?? "", action: HISTORICAL_REQUEST_ACTION, title, prompt: description });
  if (verdict.ok) return { decision: "convert", matter: matter!, category: null, destination: null, reason: `materia ${matter} riservata, contenuto ammesso` };
  if (matter) {
    // Declared reserved matter but forbidden content: conflicting signals.
    return uncertain(`conflict_${verdict.category}`, `materia ${matter} dichiarata ma contenuto da ${verdict.destination} (${verdict.category})`, matter);
  }
  return {
    decision: "reroute",
    matter: null,
    category: verdict.category,
    destination: verdict.category === "not_reserved" ? "chain" : (verdict.destination as MigrationDestination),
    reason: verdict.message,
  };
}

function normalizeSpaces(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/** Exact perimeter: the explicit bullet list under a «Perimetro» heading, else the exact text digest. */
export function historicalRequestScope(input: { title: string; description: string | null }) {
  const description = input.description ?? "";
  const lines = description.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*(#+\s*)?\**perimetro\b[^:\n]*:?\**\s*:?\s*$/i.test(line));
  const listed: string[] = [];
  if (start >= 0) {
    for (const line of lines.slice(start + 1)) {
      const item = /^\s*[-*]\s+`?([^`]+?)`?\s*$/.exec(line);
      if (item) { listed.push(item[1]!.trim()); continue; }
      if (line.trim() === "" && listed.length === 0) continue;
      break;
    }
  }
  if (listed.length > 0) return { resources: [...new Set(listed)].sort() };
  const title = normalizeSpaces(input.title.replace(/\(?\bAGE-\d+\)?/g, ""));
  const digest = createHash("sha256").update(`${title}\n${normalizeSpaces(description)}`).digest("hex");
  return { resources: [`text-sha256:${digest}`] };
}

export type MigrationItem = {
  issueId: string;
  identifier: string | null;
  title: string;
  addresseeUserId: string;
  waitingIssueIds: string[];
  decision: MigrationDecision;
  matter: string | null;
  category: string | null;
  reason: string;
  targetAgentId: string | null;
  scopeDigest: string | null;
  resources: string[] | null;
  duplicateOfIssueId: string | null;
};

export type MigrationPlan = {
  items: MigrationItem[];
  counts: Record<MigrationDecision, number>;
  missingRoutes: string[];
};

export function humanRequestMigrationService(db: Db) {
  async function resolveRoutes(companyId: string, overrides: MigrationRoutes = {}) {
    const rows = await db.select({ id: agents.id, name: agents.name, role: agents.role, status: agents.status })
      .from(agents).where(eq(agents.companyId, companyId));
    const active = rows.filter((row) => row.status !== "terminated");
    const byName = (name: string) => active.find((row) => row.name.trim().toLowerCase() === name.toLowerCase())?.id ?? null;
    return {
      IT: overrides.IT ?? byName("IT"),
      Sicurezza: overrides.Sicurezza ?? byName("Sicurezza"),
      CTO: overrides.CTO ?? byName("CTO") ?? active.find((row) => row.role === "cto")?.id ?? null,
    } as Record<"IT" | "Sicurezza" | "CTO", string | null>;
  }

  async function plan(companyId: string, options: { routes?: MigrationRoutes; userId?: string | null } = {}): Promise<MigrationPlan> {
    const routes = await resolveRoutes(companyId, options.routes);
    const filters = [
      eq(issues.companyId, companyId),
      isNotNull(issues.assigneeUserId),
      notInArray(issues.status, CLOSED),
      visibleIssueCondition(),
    ];
    if (options.userId) filters.push(eq(issues.assigneeUserId, options.userId));
    const humanTasks = await db.select({
      id: issues.id, identifier: issues.identifier, title: issues.title, description: issues.description,
      assigneeUserId: issues.assigneeUserId, parentId: issues.parentId,
    }).from(issues).where(and(...filters)).orderBy(asc(issues.createdAt), asc(issues.identifier), asc(issues.id));

    const humanIds = humanTasks.map((task) => task.id);
    const edges = humanIds.length
      ? await db.select({ blockerId: issueRelations.issueId, blockedId: issueRelations.relatedIssueId, status: issues.status, agentId: issues.assigneeAgentId })
        .from(issueRelations)
        .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
        .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"), inArray(issueRelations.issueId, humanIds)))
      : [];
    const parentIds = humanTasks.map((task) => task.parentId).filter((id): id is string => !!id);
    const parents = parentIds.length
      ? await db.select({ id: issues.id, status: issues.status, agentId: issues.assigneeAgentId }).from(issues).where(inArray(issues.id, parentIds))
      : [];
    const agentIds = new Set<string>();
    for (const edge of edges) if (edge.agentId) agentIds.add(edge.agentId);
    for (const parent of parents) if (parent.agentId) agentIds.add(parent.agentId);
    const managers = agentIds.size
      ? await db.select({ id: agents.id, reportsTo: agents.reportsTo }).from(agents).where(inArray(agents.id, [...agentIds]))
      : [];

    const firstByDigest = new Map<string, string>();
    const items: MigrationItem[] = [];
    const missingRoutes = new Set<string>();
    for (const task of humanTasks) {
      const waiting = edges
        .filter((edge) => edge.blockerId === task.id && edge.agentId && !CLOSED.includes(edge.status))
        .map((edge) => ({ id: edge.blockedId, agentId: edge.agentId! }));
      if (waiting.length === 0) {
        const parent = parents.find((row) => row.id === task.parentId);
        if (parent?.agentId && !CLOSED.includes(parent.status)) waiting.push({ id: parent.id, agentId: parent.agentId });
      }
      const base = {
        issueId: task.id, identifier: task.identifier, title: task.title, addresseeUserId: task.assigneeUserId!,
        waitingIssueIds: [...new Set(waiting.map((row) => row.id))],
        targetAgentId: null, scopeDigest: null, resources: null, duplicateOfIssueId: null,
      };
      if (waiting.length === 0) {
        items.push({ ...base, decision: "untouched", matter: null, category: null, reason: "nessun task agente in attesa" });
        continue;
      }
      const verdict = classifyHistoricalHumanRequest(task);
      if (verdict.decision === "convert") {
        const scope = historicalRequestScope(task);
        const digest = canonicalHumanRequestScope({ decisionKind: verdict.matter, action: HISTORICAL_REQUEST_ACTION, resources: scope.resources }).digest;
        const key = `${task.assigneeUserId}\u0000${verdict.matter}\u0000${digest}`;
        const first = firstByDigest.get(key) ?? null;
        if (!first) firstByDigest.set(key, task.id);
        items.push({
          ...base, decision: "convert", matter: verdict.matter, category: null, reason: verdict.reason,
          scopeDigest: digest, resources: scope.resources, duplicateOfIssueId: first,
        });
        continue;
      }
      let targetAgentId: string | null;
      if (verdict.destination === "chain") {
        const manager = managers.find((row) => row.id === waiting[0]!.agentId)?.reportsTo ?? null;
        targetAgentId = manager ?? routes.CTO;
        if (!targetAgentId) missingRoutes.add("CTO");
      } else {
        targetAgentId = routes[verdict.destination];
        if (!targetAgentId) missingRoutes.add(verdict.destination);
      }
      items.push({ ...base, decision: verdict.decision, matter: verdict.matter, category: verdict.category, reason: verdict.reason, targetAgentId });
    }
    const counts: Record<MigrationDecision, number> = { convert: 0, reroute: 0, uncertain: 0, untouched: 0 };
    for (const item of items) counts[item.decision] += 1;
    return { items, counts, missingRoutes: [...missingRoutes] };
  }

  async function apply(companyId: string, options: { runId: string; routes?: MigrationRoutes; userId?: string | null }) {
    const runId = options.runId.trim();
    if (!runId) throw new Error("apply needs a run id");
    const migration = await plan(companyId, options);
    if (migration.missingRoutes.length) {
      throw new Error(`Destinatari mancanti: ${migration.missingRoutes.join(", ")} (usa --route NOME=<agentId>)`);
    }
    const identifierOf = new Map(migration.items.map((item) => [item.issueId, item.identifier ?? item.issueId]));
    const requests = sharedHumanRequestService(db);
    let applied = 0;
    const results: Array<{ issueId: string; decision: MigrationDecision; requestId?: string }> = [];

    for (const item of migration.items) {
      if (item.decision === "untouched") continue;
      if (item.decision === "convert") {
        let requestId: string | null = null;
        for (const waitingId of item.waitingIssueIds) {
          const { request } = await requests.requestOrSubscribe(
            { id: waitingId, companyId },
            {
              addresseeUserId: item.addresseeUserId,
              decisionKind: item.matter!,
              action: HISTORICAL_REQUEST_ACTION,
              resources: item.resources!,
              title: item.title,
              prompt: `Richiesta storica ${item.identifier ?? item.issueId} migrata (AGE-8350): ${item.title}`,
              detailsMarkdown: `Origine: ${item.identifier ?? item.issueId} · run di migrazione \`${runId}\``,
            },
            {},
          );
          requestId ??= request.id;
        }
        const duplicate = item.duplicateOfIssueId ? identifierOf.get(item.duplicateOfIssueId) : null;
        const body = [
          duplicate
            ? `Doppione di ${duplicate}: stessa materia ${item.matter} e stesso perimetro esatto. Ritirato dalla migrazione AGE-8350.`
            : `Migrata a richiesta condivisa (${item.matter}) sui task agenti in attesa. Ritirata dalla migrazione AGE-8350.`,
          `Chiave di perimetro: \`${item.scopeDigest}\` · richiesta \`${requestId}\` · run \`${runId}\`.`,
          "La risposta arriva sulla card della richiesta; nessuna scadenza vale come sì.",
        ].join("\n\n");
        const changed = await db.transaction(async (tx) => {
          const [current] = await tx.select({ status: issues.status }).from(issues).where(eq(issues.id, item.issueId)).for("update");
          if (!current || CLOSED.includes(current.status)) return false;
          if (await alreadyMigratedTx(tx as unknown as Db, companyId, item.issueId)) return false;
          const now = new Date();
          await tx.update(issues).set({ status: "cancelled", cancelledAt: now, updatedAt: now }).where(eq(issues.id, item.issueId));
          await tx.insert(issueComments).values({ companyId, issueId: item.issueId, authorType: "system", body });
          await tx.insert(activityLog).values({
            companyId, actorType: "system", actorId: "human_request_migration", action: HUMAN_REQUEST_MIGRATION_ACTION,
            entityType: "issue", entityId: item.issueId,
            details: {
              runId, decision: item.decision, matter: item.matter, key: item.scopeDigest, requestId,
              duplicateOfIssueId: item.duplicateOfIssueId, waitingIssueIds: item.waitingIssueIds,
            },
          });
          return true;
        });
        if (changed) { applied += 1; results.push({ issueId: item.issueId, decision: item.decision, requestId: requestId ?? undefined }); }
        continue;
      }

      const destinationLabel = item.decision === "uncertain" ? "CTO (caso incerto)" : `agente competente (${item.category})`;
      const body = [
        `Non è una richiesta per Jegor: passa all'${destinationLabel}. Migrazione AGE-8350, run \`${runId}\`.`,
        `Motivo: ${item.reason}`,
        "Regole: richieste-jegor.md, decisioni.md (materie R1–R8). Nessun perimetro esteso per somiglianza.",
      ].join("\n\n");
      const changed = await db.transaction(async (tx) => {
        const [current] = await tx.select({ status: issues.status, assigneeUserId: issues.assigneeUserId })
          .from(issues).where(eq(issues.id, item.issueId)).for("update");
        if (!current || CLOSED.includes(current.status) || !current.assigneeUserId) return false;
        if (await alreadyMigratedTx(tx as unknown as Db, companyId, item.issueId)) return false;
        await tx.update(issues).set({ status: "todo", assigneeUserId: null, assigneeAgentId: item.targetAgentId, updatedAt: new Date() })
          .where(eq(issues.id, item.issueId));
        await tx.insert(issueComments).values({ companyId, issueId: item.issueId, authorType: "system", body });
        await tx.insert(activityLog).values({
          companyId, actorType: "system", actorId: "human_request_migration", action: HUMAN_REQUEST_MIGRATION_ACTION,
          entityType: "issue", entityId: item.issueId, agentId: item.targetAgentId,
          details: {
            runId, decision: item.decision, category: item.category, matter: item.matter, reason: item.reason,
            fromUserId: item.addresseeUserId, toAgentId: item.targetAgentId, waitingIssueIds: item.waitingIssueIds,
          },
        });
        return true;
      });
      if (changed) { applied += 1; results.push({ issueId: item.issueId, decision: item.decision }); }
    }
    return { runId, applied, counts: migration.counts, results };
  }

  async function alreadyMigratedTx(tx: Db, companyId: string, issueId: string) {
    const [row] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, HUMAN_REQUEST_MIGRATION_ACTION),
    )).limit(1);
    return !!row;
  }

  /**
   * Walk every open agent task up its open `blocks` edges to the terminals and
   * count the chains that end on a user-assigned task, by class.
   */
  async function census(companyId: string) {
    const open = await db.select({
      id: issues.id, identifier: issues.identifier, title: issues.title, description: issues.description,
      assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
    }).from(issues).where(and(eq(issues.companyId, companyId), notInArray(issues.status, CLOSED), visibleIssueCondition()));
    const byId = new Map(open.map((row) => [row.id, row]));
    const edges = await db.select({ blockerId: issueRelations.issueId, blockedId: issueRelations.relatedIssueId })
      .from(issueRelations).where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));
    const blockersOf = new Map<string, string[]>();
    for (const edge of edges) {
      if (!byId.has(edge.blockerId) || !byId.has(edge.blockedId)) continue;
      blockersOf.set(edge.blockedId, [...(blockersOf.get(edge.blockedId) ?? []), edge.blockerId]);
    }
    const terminalsMemo = new Map<string, Set<string>>();
    const terminals = (id: string, path: Set<string>): Set<string> => {
      const memo = terminalsMemo.get(id);
      if (memo) return memo;
      const blockers = (blockersOf.get(id) ?? []).filter((b) => !path.has(b));
      const out = new Set<string>();
      if (blockers.length === 0) out.add(id);
      for (const blocker of blockers) {
        for (const terminal of terminals(blocker, new Set([...path, blocker]))) out.add(terminal);
      }
      terminalsMemo.set(id, out);
      return out;
    };
    const byClass = { lawful: 0, forbidden: 0, uncertain: 0 };
    const chains: Array<{ rootIssueId: string; root: string | null; terminalIssueId: string; terminal: string | null; class: keyof typeof byClass }> = [];
    let chainsChecked = 0;
    for (const root of open) {
      if (!root.assigneeAgentId || !blockersOf.has(root.id)) continue;
      for (const terminalId of terminals(root.id, new Set([root.id]))) {
        chainsChecked += 1;
        const terminal = byId.get(terminalId)!;
        if (!terminal.assigneeUserId) continue;
        const verdict = classifyHistoricalHumanRequest(terminal);
        const cls = verdict.decision === "convert" ? "lawful" : verdict.decision === "reroute" ? "forbidden" : "uncertain";
        byClass[cls] += 1;
        chains.push({ rootIssueId: root.id, root: root.identifier, terminalIssueId: terminalId, terminal: terminal.identifier, class: cls });
      }
    }
    return { chainsChecked, chainsEndingOnUser: chains.length, byClass, chains };
  }

  return { plan, apply, census, resolveRoutes };
}
