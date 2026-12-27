import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, pluginJobRuns, pluginJobs, plugins } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createPluginJobScheduler } from "./plugin-job-scheduler.js";
import { pluginJobStore } from "./plugin-job-store.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping plugin job scheduler orphan tests: ${support.reason}`);

describe.skipIf(!support.supported)("plugin job scheduler orphaned runs", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-plugin-job-orphans");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function fixture(runs: Array<{ status: string; ageMs: number }>) {
    const key = `plugin-${Math.random().toString(36).slice(2, 8)}`;
    const [plugin] = await db.insert(plugins).values({ pluginKey: key, packageName: key, version: "1.0.0", manifestJson: { id: key } as never, status: "ready" }).returning();
    const [job] = await db.insert(pluginJobs).values({ pluginId: plugin.id, jobKey: "sync", schedule: "*/5 * * * *", status: "active", nextRunAt: new Date(Date.now() - 60_000) }).returning();
    const rows = [];
    for (const run of runs) {
      const at = new Date(Date.now() - run.ageMs);
      const [row] = await db.insert(pluginJobRuns).values({ jobId: job.id, pluginId: plugin.id, trigger: "schedule", status: run.status as never, startedAt: at, createdAt: at }).returning();
      rows.push(row);
    }
    const call = vi.fn(async () => undefined);
    const scheduler = createPluginJobScheduler({
      db, jobStore: pluginJobStore(db), jobTimeoutMs: 5 * 60_000,
      workerManager: { isRunning: () => true, call } as never,
    });
    return { plugin, job, rows, call, scheduler };
  }

  it("marks stale running/queued rows as orphaned failed and dispatches the job again", async () => {
    const f = await fixture([{ status: "running", ageMs: 3_600_000 }, { status: "queued", ageMs: 7_200_000 }]);
    await f.scheduler.tick();
    for (const row of f.rows) {
      const [after] = await db.select().from(pluginJobRuns).where(eq(pluginJobRuns.id, row.id));
      expect(after).toMatchObject({ status: "failed", error: "orphaned" });
      expect(after.finishedAt).not.toBeNull();
    }
    expect(f.call).toHaveBeenCalledTimes(1);
  });

  it("leaves a recent running row alone (the run may still be in flight)", async () => {
    const f = await fixture([{ status: "running", ageMs: 30_000 }]);
    await f.scheduler.reapOrphanedRuns();
    const [after] = await db.select().from(pluginJobRuns).where(eq(pluginJobRuns.id, f.rows[0].id));
    expect(after.status).toBe("running");
  });
});
