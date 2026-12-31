import { EventEmitter } from "node:events";
import { and, eq, gt, gte, isNull, notInArray, sql } from "drizzle-orm";
import {
  agents,
  clipcityBuildingStates,
  clipcityCities,
  clipcityObjects,
  costEvents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import { RECOVERY_INTERVAL_S, RECOVERY_TIMEOUT_S } from "./clipcity-timing.js";

/** Live state of the buildings (spec 001, FR-030/FR-031/FR-033; contract v2 `GET /stream`, `GET /state`). */

export type BuildingActivity = "idle" | "working" | "blocked" | "paused" | "abandoned";

export interface StateIssue {
  status: string;
  description?: string | null;
  unblockDescriptor?: { owner: unknown; action?: string } | null;
}

export interface BuildingStateInput {
  entityType: string;
  agentStatus?: string | null;
  /** Runs in progress for this building (agents: its own; projects: of the agents holding its open tasks). */
  runningRuns: number;
  issues: StateIssue[];
  monthSpendCents: number | null;
  diskBytes?: number | null;
}

export interface BuildingStateValues {
  activity: BuildingActivity;
  openTasks: number;
  blockedTasks: number;
  needsJegorCount: number;
  monthSpendCents: number | null;
  diskBytes: number | null;
}

export interface BuildingStatePayload extends BuildingStateValues {
  objectId: string;
  entityType: string;
  entityId: string | null;
  stateVersion: number;
  computedAt: string;
}

export interface StatesDiff {
  stateVersion: number;
  states: BuildingStatePayload[];
}

const CLOSED = ["done", "cancelled"] as const;
const RESERVED_MATTER_RE = /^\s*Materia riservata:\s*R([1-9])\b/i;

/**
 * "Waiting for Jegor" counts only blocked tasks whose unblock owner is the board (or a user) and that declare one
 * of the reserved matters R1-R9 (FR-033). Local filter: same marker used by the assignment guard.
 */
export function isNeedsJegor(issue: StateIssue): boolean {
  if (issue.status !== "blocked") return false;
  const owner = issue.unblockDescriptor?.owner;
  const humanOwner = owner === "board" || (typeof owner === "object" && owner !== null && "userId" in owner);
  return humanOwner && RESERVED_MATTER_RE.test(issue.description ?? "");
}

export function mapBuildingState(input: BuildingStateInput): BuildingStateValues {
  const open = input.issues.filter((i) => !(CLOSED as readonly string[]).includes(i.status));
  const blocked = open.filter((i) => i.status === "blocked").length;
  let activity: BuildingActivity = "idle";
  if (input.agentStatus === "terminated") activity = "abandoned";
  else if (input.agentStatus === "paused") activity = "paused";
  else if (input.runningRuns > 0) activity = "working";
  else if (blocked > 0) activity = "blocked";
  return {
    activity,
    openTasks: open.length,
    blockedTasks: blocked,
    needsJegorCount: open.filter(isNeedsJegor).length,
    monthSpendCents: input.monthSpendCents,
    diskBytes: input.diskBytes ?? null,
  };
}

// ---------------------------------------------------------------- hub (SSE fan-out)

const hub = new EventEmitter();
hub.setMaxListeners(0);
const lastSuccess = new Map<string, Date>();

export function subscribeStateDiffs(companyId: string, listener: (diff: StatesDiff) => void) {
  hub.on(companyId, listener);
  return () => hub.off(companyId, listener);
}

// ---------------------------------------------------------------- service

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function monthStart(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function sameValues(a: BuildingStateValues, b: BuildingStateValues) {
  return (
    a.activity === b.activity &&
    a.openTasks === b.openTasks &&
    a.blockedTasks === b.blockedTasks &&
    a.needsJegorCount === b.needsJegorCount &&
    a.monthSpendCents === b.monthSpendCents &&
    a.diskBytes === b.diskBytes
  );
}

const stateColumns = {
  objectId: clipcityBuildingStates.objectId,
  entityType: clipcityObjects.entityType,
  entityId: clipcityObjects.entityId,
  stateVersion: clipcityBuildingStates.stateVersion,
  activity: clipcityBuildingStates.activity,
  openTasks: clipcityBuildingStates.openTasks,
  blockedTasks: clipcityBuildingStates.blockedTasks,
  needsJegorCount: clipcityBuildingStates.needsJegorCount,
  monthSpendCents: clipcityBuildingStates.monthSpendCents,
  diskBytes: clipcityBuildingStates.diskBytes,
  computedAt: clipcityBuildingStates.computedAt,
};

function toPayload(row: {
  objectId: string;
  entityType: string;
  entityId: string | null;
  stateVersion: number;
  activity: string;
  openTasks: number;
  blockedTasks: number;
  needsJegorCount: number;
  monthSpendCents: number | null;
  diskBytes: number | null;
  computedAt: Date;
}): BuildingStatePayload {
  return { ...row, activity: row.activity as BuildingActivity, computedAt: row.computedAt.toISOString() };
}

export class StateRoundInterrupted extends Error {
  constructor() {
    super("state round interrupted");
  }
}

export function clipcityStateService(db: Db) {
  async function recomputeBuildingStates(companyId: string, options: { signal?: AbortSignal; now?: Date } = {}) {
    const { signal } = options;
    const now = options.now ?? new Date();
    const check = () => {
      if (signal?.aborted) throw new StateRoundInterrupted();
    };
    check();

    const objects = await db
      .select({ id: clipcityObjects.id, entityType: clipcityObjects.entityType, entityId: clipcityObjects.entityId })
      .from(clipcityObjects)
      .where(and(eq(clipcityObjects.companyId, companyId), isNull(clipcityObjects.demolishedAt)));
    check();
    const staff = await db.select({ id: agents.id, status: agents.status }).from(agents).where(eq(agents.companyId, companyId));
    const runs = await db
      .select({ agentId: heartbeatRuns.agentId, n: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running")))
      .groupBy(heartbeatRuns.agentId);
    check();
    const open = await db
      .select({
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
        status: issues.status,
        description: issues.description,
        unblockDescriptor: issues.unblockDescriptor,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), isNull(issues.hiddenAt), notInArray(issues.status, [...CLOSED])));
    check();
    const since = monthStart(now);
    const spend = await db
      .select({
        agentId: costEvents.agentId,
        projectId: costEvents.projectId,
        cents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::float8`,
      })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, since)))
      .groupBy(costEvents.agentId, costEvents.projectId);
    check();

    const agentStatus = new Map(staff.map((a) => [a.id, a.status]));
    const runningByAgent = new Map(runs.map((r) => [r.agentId, r.n]));
    const spendByAgent = new Map<string, number>();
    const spendByProject = new Map<string, number>();
    for (const row of spend) {
      if (row.agentId) spendByAgent.set(row.agentId, (spendByAgent.get(row.agentId) ?? 0) + row.cents);
      if (row.projectId) spendByProject.set(row.projectId, (spendByProject.get(row.projectId) ?? 0) + row.cents);
    }

    const computed = objects.map((o) => {
      let input: BuildingStateInput;
      if (o.entityType === "agent" && o.entityId) {
        input = {
          entityType: o.entityType,
          agentStatus: agentStatus.get(o.entityId) ?? null,
          runningRuns: runningByAgent.get(o.entityId) ?? 0,
          issues: open.filter((i) => i.assigneeAgentId === o.entityId),
          monthSpendCents: Math.round(spendByAgent.get(o.entityId) ?? 0),
        };
      } else if (o.entityType === "project" && o.entityId) {
        const own = open.filter((i) => i.projectId === o.entityId);
        const holders = new Set(own.map((i) => i.assigneeAgentId).filter((id): id is string => !!id));
        input = {
          entityType: o.entityType,
          runningRuns: [...holders].filter((id) => (runningByAgent.get(id) ?? 0) > 0).length,
          issues: own,
          monthSpendCents: Math.round(spendByProject.get(o.entityId) ?? 0),
        };
      } else {
        input = { entityType: o.entityType, runningRuns: 0, issues: [], monthSpendCents: null };
      }
      return { object: o, values: mapBuildingState(input) };
    });

    const result = await db.transaction(async (tx: Tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`clipcity-state:${companyId}`}))`);
      check();
      const existing = await tx
        .select()
        .from(clipcityBuildingStates)
        .where(eq(clipcityBuildingStates.companyId, companyId));
      const byObject = new Map(existing.map((s) => [s.objectId, s]));
      const current = existing.reduce((max, s) => Math.max(max, s.stateVersion), 0);
      const changed = computed
        .map((c) => {
          const prev = byObject.get(c.object.id);
          // disk usage comes from another source: keep what is stored, NULL while absent
          const values = { ...c.values, diskBytes: prev?.diskBytes ?? c.values.diskBytes };
          return { ...c, values, prev };
        })
        .filter((c) => !c.prev || !sameValues(c.values, { ...c.prev, activity: c.prev.activity as BuildingActivity }));
      if (changed.length === 0) return { stateVersion: current, changedPayloads: [] as BuildingStatePayload[] };
      const stateVersion = current + 1;
      for (const c of changed) {
        const row = { companyId, stateVersion, ...c.values, computedAt: now, updatedAt: now };
        await tx
          .insert(clipcityBuildingStates)
          .values({ objectId: c.object.id, ...row })
          .onConflictDoUpdate({ target: clipcityBuildingStates.objectId, set: row });
      }
      check();
      return {
        stateVersion,
        changedPayloads: changed.map((c) =>
          toPayload({
            objectId: c.object.id,
            entityType: c.object.entityType,
            entityId: c.object.entityId,
            stateVersion,
            computedAt: now,
            ...c.values,
          }),
        ),
      };
    });
    lastSuccess.set(companyId, now);
    if (result.changedPayloads.length > 0) hub.emit(companyId, { stateVersion: result.stateVersion, states: result.changedPayloads });
    return { stateVersion: result.stateVersion, changed: result.changedPayloads, computedAt: now };
  }

  /** States newer than `since`; computes them once if the company has none yet. */
  async function statesSince(companyId: string, since = 0) {
    const read = async () =>
      db
        .select(stateColumns)
        .from(clipcityBuildingStates)
        .innerJoin(clipcityObjects, eq(clipcityObjects.id, clipcityBuildingStates.objectId))
        .where(and(eq(clipcityBuildingStates.companyId, companyId), gt(clipcityBuildingStates.stateVersion, since)));
    let rows = await read();
    const hasStates = await db
      .select({ id: clipcityBuildingStates.objectId })
      .from(clipcityBuildingStates)
      .where(eq(clipcityBuildingStates.companyId, companyId))
      .limit(1);
    if (hasStates.length === 0) {
      await recomputeBuildingStates(companyId);
      rows = await read();
    }
    const [{ version, computed }] = await db
      .select({
        version: sql<number>`coalesce(max(${clipcityBuildingStates.stateVersion}), 0)::int`,
        computed: sql<Date | null>`max(${clipcityBuildingStates.computedAt})`,
      })
      .from(clipcityBuildingStates)
      .where(eq(clipcityBuildingStates.companyId, companyId));
    const computedAt = lastSuccess.get(companyId) ?? (computed ? new Date(computed) : new Date(0));
    return { stateVersion: version, states: rows.map(toPayload), computedAt: computedAt.toISOString() };
  }

  async function companiesWithCity(): Promise<string[]> {
    const rows = await db.select({ companyId: clipcityCities.companyId }).from(clipcityCities);
    return rows.map((r) => r.companyId);
  }

  async function hasCity(companyId: string) {
    const rows = await db.select({ id: clipcityCities.id }).from(clipcityCities).where(eq(clipcityCities.companyId, companyId)).limit(1);
    return rows.length > 0;
  }

  return { recomputeBuildingStates, statesSince, companiesWithCity, hasCity };
}

// ---------------------------------------------------------------- rounds: lock per company, timeout, reconciler

export type RoundResult = { status: "done" } | { status: "skipped" } | { status: "timeout" } | { status: "error" };

export interface StateRunnerOptions {
  recompute: (companyId: string, signal: AbortSignal) => Promise<unknown>;
  timeoutS?: number;
  onError?: (error: unknown, companyId: string) => void;
}

/** One round at a time per company; a round past the timeout is aborted (it commits nothing) and the next restarts. */
export function createStateRunner(options: StateRunnerOptions) {
  const timeoutS = options.timeoutS ?? RECOVERY_TIMEOUT_S;
  const running = new Set<string>();
  async function run(companyId: string): Promise<RoundResult> {
    if (running.has(companyId)) return { status: "skipped" };
    running.add(companyId);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, timeoutS * 1000);
    });
    try {
      const round = Promise.resolve(options.recompute(companyId, controller.signal)).then(
        () => "done" as const,
        (error: unknown) => {
          if (controller.signal.aborted) return "timeout" as const;
          options.onError?.(error, companyId);
          return "error" as const;
        },
      );
      const outcome = await Promise.race([round, timedOut]);
      if (outcome === "timeout") {
        options.onError?.(new Error(`state round exceeded ${timeoutS}s`), companyId);
        round.catch(() => undefined);
      }
      return { status: outcome };
    } finally {
      clearTimeout(timer);
      running.delete(companyId);
    }
  }
  return { run };
}

export function createStateReconciler(options: {
  runner: { run: (companyId: string) => Promise<RoundResult> };
  listCompanyIds: () => Promise<string[]>;
  intervalS?: number;
}) {
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = async () => {
    const ids = await options.listCompanyIds().catch(() => [] as string[]);
    await Promise.all(ids.map((id) => options.runner.run(id)));
  };
  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), (options.intervalS ?? RECOVERY_INTERVAL_S) * 1000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };
}

// ---------------------------------------------------------------- wiring to the domain events

const EVENT_DEBOUNCE_MS = 1000;

function isDomainTrigger(event: LiveEvent) {
  if (event.type === "agent.status" || event.type.startsWith("heartbeat.run.")) {
    return event.type !== "heartbeat.run.log" && event.type !== "heartbeat.run.event";
  }
  if (event.type !== "activity.logged") return false;
  const action = String((event.payload as { action?: unknown }).action ?? "");
  return action.startsWith("issue") || action.startsWith("approval") || action.startsWith("agent");
}

/** Subscribes to the domain events and runs the recovery job every RECOVERY_INTERVAL_S. Returns the stop function. */
export function startClipcityLiveState(db: Db, onError?: (error: unknown, companyId: string) => void) {
  const service = clipcityStateService(db);
  const runner = createStateRunner({
    recompute: (companyId, signal) => service.recomputeBuildingStates(companyId, { signal }),
    onError,
  });
  const reconciler = createStateReconciler({ runner, listCompanyIds: service.companiesWithCity });
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const unsubscribe = subscribeAllCompanyLiveEvents((event) => {
    if (!isDomainTrigger(event) || pending.has(event.companyId)) return;
    const timer = setTimeout(() => {
      pending.delete(event.companyId);
      void service.hasCity(event.companyId).then((has) => (has ? runner.run(event.companyId) : undefined)).catch((e) => onError?.(e, event.companyId));
    }, EVENT_DEBOUNCE_MS);
    timer.unref?.();
    pending.set(event.companyId, timer);
  });
  reconciler.start();
  return () => {
    unsubscribe();
    reconciler.stop();
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  };
}

