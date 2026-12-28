// AGE-8350: one-off migration of historical human requests (AGE-8326 point 5).
//
//   tsx scripts/migrate-human-requests.ts --company <id>                       # preview, writes nothing
//   tsx scripts/migrate-human-requests.ts --company <id> --census              # chains up to their terminal
//   tsx scripts/migrate-human-requests.ts --company <id> --apply --run-id <id> # apply (idempotent)
//   [--user <userId>] [--route IT=<agentId>] [--route Sicurezza=<agentId>] [--route CTO=<agentId>] [--json]
//
// Production run is coordinated with AGE-8334 and happens only after the
// preview has been checked.
import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { humanRequestMigrationService, type MigrationRoutes } from "../server/src/services/human-request-migration.js";

function flag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

function routes(): MigrationRoutes {
  const out: MigrationRoutes = {};
  process.argv.forEach((arg, index) => {
    if (arg !== "--route") return;
    const [name, id] = (process.argv[index + 1] ?? "").split("=");
    if ((name === "IT" || name === "Sicurezza" || name === "CTO") && id) out[name] = id;
    else throw new Error(`--route vuole IT=<id>, Sicurezza=<id> o CTO=<id>, non «${process.argv[index + 1]}»`);
  });
  return out;
}

async function main() {
  const companyId = flag("--company");
  if (!companyId) throw new Error("--company <id> è obbligatorio");
  const config = loadConfig();
  const dbUrl = process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const svc = humanRequestMigrationService(createDb(dbUrl));
  const json = process.argv.includes("--json");
  const userId = flag("--user");

  if (process.argv.includes("--census")) {
    const census = await svc.census(companyId);
    if (json) { console.log(JSON.stringify(census, null, 2)); return; }
    console.log(`Catene controllate: ${census.chainsChecked}`);
    console.log(`Catene con terminale assegnato a un utente: ${census.chainsEndingOnUser}`);
    console.log(`  lecite ${census.byClass.lawful} · vietate ${census.byClass.forbidden} · incerte ${census.byClass.uncertain}`);
    for (const chain of census.chains) console.log(`  ${chain.root} → … → ${chain.terminal} [${chain.class}]`);
    return;
  }

  if (process.argv.includes("--apply")) {
    const runId = flag("--run-id");
    if (!runId) throw new Error("--apply vuole --run-id <id> (finisce nell'audit)");
    const before = await svc.census(companyId);
    const result = await svc.apply(companyId, { runId, routes: routes(), userId });
    const after = await svc.census(companyId);
    const summary = { runId, applied: result.applied, counts: result.counts, chainsEndingOnUser: { before: before.chainsEndingOnUser, after: after.chainsEndingOnUser }, after: after.byClass };
    console.log(json ? JSON.stringify({ ...summary, results: result.results }, null, 2) : JSON.stringify(summary, null, 2));
    return;
  }

  const plan = await svc.plan(companyId, { routes: routes(), userId });
  if (json) { console.log(JSON.stringify(plan, null, 2)); return; }
  console.log("ANTEPRIMA (nessuna scrittura)");
  console.log(`Voci: ${plan.items.length} · ${JSON.stringify(plan.counts)}`);
  if (plan.missingRoutes.length) console.log(`Destinatari mancanti: ${plan.missingRoutes.join(", ")} — l'applicazione si fermerebbe`);
  for (const item of plan.items) {
    const target = item.decision === "convert"
      ? `${item.matter} key=${item.scopeDigest?.slice(0, 12)}${item.duplicateOfIssueId ? ` doppione` : ""}`
      : item.targetAgentId ? `→ ${item.targetAgentId}` : "";
    console.log(`${item.identifier ?? item.issueId}\t${item.decision}\t${item.category ?? ""}\t${target}\tin attesa: ${item.waitingIssueIds.length}\t${item.title}`);
  }
}

void main().catch((error) => {
  console.error(`Migrazione richieste umane: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
