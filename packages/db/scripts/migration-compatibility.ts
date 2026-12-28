// Reports whether migrations can be applied while the previous release is
// still running. See "Migration compatibility with the running release" in
// doc/DATABASE.md.
//
//   tsx scripts/migration-compatibility.ts                 summary of every migration
//   tsx scripts/migration-compatibility.ts --json          per-migration results as JSON
//   tsx scripts/migration-compatibility.ts <file.sql>...   classify the named files
//   tsx scripts/migration-compatibility.ts --check [--base <ref>]
//       fail when a migration added since the merge base with <ref>
//       (default origin/master, then master) is `unknown` or `requires_staging`
//       without an override
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MIGRATION_COMPAT_DIRECTIVE,
  checkNewMigrationCompatibility,
  classifyMigrationSequence,
  parseNonTransactionalMigrations,
  summarizeMigrationCompatibility,
  type MigrationCompatInput,
} from "../src/migration-compatibility.js";

const migrationsDir = fileURLToPath(new URL("../src/migrations", import.meta.url));
const executorPath = fileURLToPath(new URL("../src/client.ts", import.meta.url));

function journalFiles(): string[] {
  const journal = JSON.parse(readFileSync(path.join(migrationsDir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  // Apply order: journal idx, then file name (the journal repeats an idx).
  return [...journal.entries]
    .sort((left, right) => left.idx - right.idx || left.tag.localeCompare(right.tag))
    .map((entry) => `${entry.tag}.sql`);
}

// Fork: migrations already released (under their old names 0417..0427, see
// LEGACY_MIGRATION_NAME_ALIASES in src/client.ts) whose SQL cannot gain the
// leading override directive, because the migrator journals the sha256 of the
// file and production already holds that hash. The directive lives here
// instead, pinned to the released hash: any edit to the file voids it and the
// classifier verdict applies again.
const RELEASED_MIGRATION_COMPAT_OVERRIDES: Readonly<Record<string, { readonly sha256: string; readonly directive: string }>> = {
  "0587_run_lookup_indexes.sql": {
    sha256: "e2a6870e222af07510bb417faaff043be97cf804a9d24275ba80558964e6b1ff",
    directive: "online_compatible: only adds four btree indexes (two partial) that no release depends on; already applied in production as 0417 with this hash, so it only builds on databases where heartbeat_runs and issues are small.",
  },
  "0588_issue_verifica_separata.sql": {
    sha256: "ae17c3e0830529d4f3b39d08b1c3008e84813e5143a4d78458a42bd0e3a2987d",
    directive: "online_compatible: creates the new verifica schema and copies issues into its own tables; the two triggers on issues only append history rows through SECURITY DEFINER functions and never reject a write of the previous release. Already applied in production as 0418 with this hash.",
  },
  "0592_human_request_deadline_outcome.sql": {
    sha256: "ba05b032cb22037057e41c38b4842e6f6d33d87e3e1fb8a03ac5cf3b2730363c",
    directive: "online_compatible: adds columns with defaults or NULL and two indexes on shared_human_requests tables created by 0591 in the same release, which no previous release reads or writes. Already applied in production as 0422 with this hash.",
  },
  "0593_global_run_admission_idx.sql": {
    sha256: "24d377c8d6a97d0e184481d02624a7c7acc3d6021ebaeed3bb247bf686b0118f",
    directive: "online_compatible: only adds a partial index on heartbeat_runs limited to queued and running runs; already applied in production as 0423 with this hash.",
  },
  "0595_issue_backlog_entered_at.sql": {
    sha256: "ec0c61318c653c796e6d10fb0e398dc92a1b1b1989160eddb61d1a0078c6ae9b",
    directive: "online_compatible: adds a nullable column, backfills it only for backlog issues, and adds a trigger that sets only that column and never rejects a write; the previous release ignores the column. Already applied in production as 0425 with this hash.",
  },
  "0597_clipcity_ledger_append_only.sql": {
    sha256: "b117eaaab486b12c14c1d0ba7e9f23d93f310b4b88a71c57ac63c236e404d2c4",
    directive: "online_compatible: adds append-only triggers on clipcity_ledger, created by 0596 in the same release and never written by a previous release with UPDATE or DELETE. Already applied in production as 0427 with this hash.",
  },
};

function read(file: string): MigrationCompatInput {
  const fileName = path.basename(file);
  const sql = readFileSync(file, "utf8");
  const released = RELEASED_MIGRATION_COMPAT_OVERRIDES[fileName];
  if (released && createHash("sha256").update(sql).digest("hex") === released.sha256) {
    return { fileName, sql: `-- ${MIGRATION_COMPAT_DIRECTIVE} ${released.directive}\n${sql}` };
  }
  return { fileName, sql };
}

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: migrationsDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** Journal migrations split by whether the merge base has them, or null without git history. */
function migrationsAddedSince(requestedBase: string | null): { base: string; prior: string[]; files: string[] } | null {
  for (const ref of requestedBase ? [requestedBase] : ["origin/master", "master"]) {
    const base = git(["merge-base", "HEAD", ref])?.trim();
    if (!base) continue;
    // ls-tree lists the current directory (the migrations folder) of the base.
    const listed = git(["ls-tree", "--name-only", base]);
    if (!listed?.includes(".sql")) continue;
    const existing = new Set(listed.split("\n"));
    const journal = journalFiles();
    return { base, prior: journal.filter((file) => existing.has(file)), files: journal.filter((file) => !existing.has(file)) };
  }
  return null;
}

function check(requestedBase: string | null): number {
  const added = migrationsAddedSince(requestedBase);
  if (!added) {
    // A source archive or shallow clone has no base to compare with. The pull
    // request policy job runs the same guard with full history.
    console.log("migration compatibility: no merge base available, skipped.");
    return requestedBase ? 2 : 0;
  }
  const nonTransactionalMigrations = parseNonTransactionalMigrations(readFileSync(executorPath, "utf8"));
  if (!nonTransactionalMigrations) {
    console.error("error: MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS was not found in packages/db/src/client.ts.");
    return 1;
  }
  const result = checkNewMigrationCompatibility(added.files.map((file) => read(path.join(migrationsDir, file))), {
    priorMigrationSql: added.prior.map((file) => read(path.join(migrationsDir, file)).sql),
    nonTransactionalMigrations,
  });
  for (const notice of result.notices) console.log(`notice: ${notice}`);
  for (const error of result.errors) console.error(`error: ${error}`);
  if (result.passed) {
    console.log(`migration compatibility: ${added.files.length} new migration(s) since ${added.base.slice(0, 12)}, none blocked.`);
  }
  return result.passed ? 0 : 1;
}

function main(): number {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const baseIndex = args.indexOf("--base");
  const base = baseIndex === -1 ? null : args[baseIndex + 1] ?? null;
  if (flag("--check")) return check(base);

  const named = args.filter((arg, index) => !arg.startsWith("--") && (baseIndex === -1 || index !== baseIndex + 1));
  const journal = journalFiles().map((file) => read(path.join(migrationsDir, file)));
  // A named file is judged after the journal migrations that precede it, or
  // after the whole journal when it is not in the journal yet.
  const results = named.length === 0
    ? classifyMigrationSequence(journal.map((input) => input.sql)).map((result, index) => ({ fileName: journal[index].fileName, ...result }))
    : named.map(read).map((input) => {
      const position = journal.findIndex((entry) => entry.fileName === input.fileName);
      const prior = (position === -1 ? journal : journal.slice(0, position)).map((entry) => entry.sql);
      return { fileName: input.fileName, ...classifyMigrationSequence([input.sql], prior)[0] };
    });
  if (flag("--json")) {
    console.log(JSON.stringify(results, null, 2));
    return 0;
  }
  if (named.length > 0) {
    for (const result of results) {
      console.log(`${result.fileName}: ${result.compatibility}${result.override ? " (override)" : ""}`);
      for (const reason of result.reasons) {
        const where = reason.statements.length ? ` [statement ${reason.statements.join(", ")}]` : "";
        console.log(`  ${reason.compatibility} ${reason.code}${where}: ${reason.message}`);
      }
    }
    return 0;
  }
  const summary = summarizeMigrationCompatibility(results);
  const percent = (count: number) => `${((count / Math.max(summary.total, 1)) * 100).toFixed(1)}%`;
  console.log(`${summary.total} migrations, ${summary.overrides} with an override`);
  for (const [compatibility, count] of Object.entries(summary.byCompatibility)) {
    console.log(`  ${compatibility.padEnd(18)} ${String(count).padStart(4)}  ${percent(count)}`);
  }
  console.log("Migrations per blocking reason:");
  for (const reason of summary.blockingReasons) {
    console.log(`  ${String(reason.migrations).padStart(4)}  ${reason.compatibility.padEnd(16)} ${reason.code}`);
  }
  return 0;
}

process.exitCode = main();
