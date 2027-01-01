import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  clipcityBuildingStates,
  clipcityCities,
  clipcityObjects,
  companies,
  costEvents,
  createDb,
  issues,
  projects,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { clipcityRoutes } from "../routes/clipcity.js";
import { errorHandler } from "../middleware/error-handler.js";
import { clipcityStateService, isNeedsJegor, mapBuildingState } from "../services/clipcity-state.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const board = { type: "board", userId: "alice", source: "session", companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] };

const base = { entityType: "agent", agentStatus: "idle", runningRuns: 0, issues: [], monthSpendCents: 0, diskBytes: null };

describe("mapBuildingState (T037)", () => {
  it("maps agent and activity to the building activity", () => {
    expect(mapBuildingState({ ...base }).activity).toBe("idle");
    expect(mapBuildingState({ ...base, runningRuns: 1 }).activity).toBe("working");
    expect(mapBuildingState({ ...base, issues: [{ status: "blocked" }] }).activity).toBe("blocked");
    expect(mapBuildingState({ ...base, runningRuns: 1, issues: [{ status: "blocked" }] }).activity).toBe("working");
    expect(mapBuildingState({ ...base, agentStatus: "paused", runningRuns: 1 }).activity).toBe("paused");
    expect(mapBuildingState({ ...base, agentStatus: "terminated" }).activity).toBe("abandoned");
  });

  it("counts open and blocked tasks (done and cancelled are closed)", () => {
    const s = mapBuildingState({
      ...base,
      issues: [{ status: "todo" }, { status: "in_progress" }, { status: "blocked" }, { status: "done" }, { status: "cancelled" }],
    });
    expect([s.openTasks, s.blockedTasks]).toEqual([3, 1]);
  });

  it("counts needs_jegor only for blocked tasks owned by the board with a declared R1-R9 matter", () => {
    const owned = { status: "blocked", unblockDescriptor: { owner: "board", action: "decide" } };
    expect(isNeedsJegor({ ...owned, description: "Materia riservata: R3\nresto" })).toBe(true);
    expect(isNeedsJegor({ ...owned, description: "Materia riservata: R0" })).toBe(false);
    expect(isNeedsJegor({ ...owned, description: "serve una decisione qualsiasi" })).toBe(false);
    expect(isNeedsJegor({ ...owned, status: "todo", description: "Materia riservata: R1" })).toBe(false);
    expect(isNeedsJegor({ status: "blocked", unblockDescriptor: { owner: { agentId: "a" }, action: "x" }, description: "Materia riservata: R1" })).toBe(false);
    expect(isNeedsJegor({ status: "blocked", unblockDescriptor: { owner: { userId: "u" }, action: "x" }, description: "Materia riservata: R9" })).toBe(true);
    const s = mapBuildingState({
      ...base,
      issues: [
        { ...owned, description: "Materia riservata: R2" },
        { ...owned, description: "no marker" },
      ],
    });
    expect(s.needsJegorCount).toBe(1);
  });

  it("passes the month spend through and keeps disk_bytes NULL when absent", () => {
    expect(mapBuildingState({ ...base, monthSpendCents: 1234 }).monthSpendCents).toBe(1234);
    expect(mapBuildingState({ ...base, monthSpendCents: null }).monthSpendCents).toBeNull();
    expect(mapBuildingState({ ...base, diskBytes: undefined }).diskBytes).toBeNull();
    expect(mapBuildingState({ ...base, diskBytes: 4096 }).diskBytes).toBe(4096);
  });
});

describe("recomputeBuildingStates and /state (T037)", () => {
  let database: EmbeddedPostgresTestDatabase;
  let db: ReturnType<typeof createDb>;
  let service: ReturnType<typeof clipcityStateService>;
  let agentId: string;
  let projectId: string;

  function app() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = board as never;
      next();
    });
    server.use("/api", clipcityRoutes(db));
    server.use(errorHandler);
    return server;
  }

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-clipcity-state-");
    db = createDb(database.connectionString);
    service = clipcityStateService(db);
    await db.insert(companies).values({ id: companyId, name: "City", issuePrefix: "CCY" });
  }, 90_000);
  beforeEach(async () => {
    await db.delete(clipcityCities);
    await db.delete(costEvents);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    const [agent] = await db.insert(agents).values({ companyId, name: "a", role: "engineer", adapterType: "claude_local" }).returning({ id: agents.id });
    const [project] = await db.insert(projects).values({ companyId, name: "p" }).returning({ id: projects.id });
    agentId = agent!.id;
    projectId = project!.id;
    const [city] = await db.insert(clipcityCities).values({ companyId, seed: "s", gridCols: 40, gridRows: 40 }).returning({ id: clipcityCities.id });
    await db.insert(clipcityObjects).values([
      { companyId, cityId: city!.id, kind: "office", entityType: "agent", entityId: agentId, zone: "z", anchorCol: 1, anchorRow: 1, width: 2, depth: 2, spriteKey: "o" },
      { companyId, cityId: city!.id, kind: "tower", entityType: "project", entityId: projectId, zone: "z", anchorCol: 6, anchorRow: 1, width: 2, depth: 2, spriteKey: "t" },
      { companyId, cityId: city!.id, kind: "bank", entityType: "civic", entityId: "bank", zone: "z", anchorCol: 10, anchorRow: 1, width: 2, depth: 2, spriteKey: "b" },
    ]);
  });
  afterAll(async () => {
    await database?.cleanup();
  }, 30_000);

  const byEntity = async () => {
    const rows = await db
      .select({ entityId: clipcityObjects.entityId, s: clipcityBuildingStates })
      .from(clipcityBuildingStates)
      .innerJoin(clipcityObjects, eq(clipcityObjects.id, clipcityBuildingStates.objectId));
    return new Map(rows.map((r) => [r.entityId, r.s]));
  };

  it("computes agent, project and civic states from the DB", async () => {
    await db.insert(issues).values([
      { companyId, projectId, title: "t1", status: "blocked", assigneeAgentId: agentId, description: "Materia riservata: R4", unblockDescriptor: { owner: "board", action: "decide" } },
      { companyId, projectId, title: "t2", status: "blocked", description: "senza marcatore", unblockDescriptor: { owner: "board", action: "decide" } },
      { companyId, projectId, title: "t3", status: "todo" },
      { companyId, projectId, title: "t4", status: "done" },
    ]);
    const now = new Date();
    await db.insert(costEvents).values({
      companyId, agentId, projectId, provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costCents: 250, occurredAt: now,
    } as never);
    await db.insert(costEvents).values({
      companyId, agentId, projectId, provider: "p", model: "m", inputTokens: 1, outputTokens: 1, costCents: 999, occurredAt: new Date(Date.UTC(2020, 0, 1)),
    } as never);
    await service.recomputeBuildingStates(companyId);
    const states = await byEntity();
    const project = states.get(projectId)!;
    expect([project.openTasks, project.blockedTasks, project.needsJegorCount, project.monthSpendCents]).toEqual([3, 2, 1, 250]);
    expect(project.activity).toBe("blocked");
    const agentState = states.get(agentId)!;
    expect([agentState.openTasks, agentState.blockedTasks, agentState.monthSpendCents]).toEqual([1, 1, 250]);
    expect(states.get("bank")!.activity).toBe("idle");
    expect(states.get("bank")!.diskBytes).toBeNull();
    expect(states.get("bank")!.monthSpendCents).toBeNull();
  });

  it("maps paused and terminated agents", async () => {
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, agentId));
    await service.recomputeBuildingStates(companyId);
    expect((await byEntity()).get(agentId)!.activity).toBe("paused");
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));
    await service.recomputeBuildingStates(companyId);
    expect((await byEntity()).get(agentId)!.activity).toBe("abandoned");
  });

  it("state_version only grows, and only when something changed", async () => {
    const v1 = (await service.recomputeBuildingStates(companyId)).stateVersion;
    const again = await service.recomputeBuildingStates(companyId);
    expect(again.stateVersion).toBe(v1);
    expect(again.changed).toEqual([]);
    await db.insert(issues).values({ companyId, projectId, title: "x", status: "todo" });
    const v2 = (await service.recomputeBuildingStates(companyId)).stateVersion;
    expect(v2).toBeGreaterThan(v1);
    await db.update(issues).set({ status: "done" }).where(eq(issues.projectId, projectId));
    const v3 = (await service.recomputeBuildingStates(companyId)).stateVersion;
    expect(v3).toBeGreaterThan(v2);
  });

  it("an interrupted round writes nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(service.recomputeBuildingStates(companyId, { signal: controller.signal })).rejects.toThrow();
    expect(await db.select().from(clipcityBuildingStates)).toHaveLength(0);
  });

  it("GET /state?since= returns only the newer states", async () => {
    const first = await request(app()).get(`/api/companies/${companyId}/clipcity/state`);
    expect(first.status).toBe(200);
    expect(first.body.states).toHaveLength(3);
    expect(typeof first.body.computedAt).toBe("string");
    const { stateVersion } = first.body;
    expect(stateVersion).toBeGreaterThan(0);
    const none = await request(app()).get(`/api/companies/${companyId}/clipcity/state?since=${stateVersion}`);
    expect(none.body.states).toEqual([]);
    expect(none.body.stateVersion).toBe(stateVersion);
    await db.insert(issues).values({ companyId, projectId, title: "n", status: "todo" });
    await service.recomputeBuildingStates(companyId);
    const diff = await request(app()).get(`/api/companies/${companyId}/clipcity/state?since=${stateVersion}`);
    expect(diff.body.states.map((s: { entityId: string }) => s.entityId).sort()).toEqual([projectId]);
    expect(diff.body.stateVersion).toBeGreaterThan(stateVersion);
  });

  it("applies the board and company guards", async () => {
    const other = "22222222-2222-4222-8222-222222222222";
    expect((await request(app()).get(`/api/companies/${other}/clipcity/state`)).status).toBe(403);
    expect((await request(app()).get(`/api/companies/${companyId}/clipcity/state?since=abc`)).status).toBe(400);
  });
});
