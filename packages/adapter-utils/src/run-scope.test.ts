import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  finalizeRunScope,
  listRunScopeRecords,
  markRunScopeRunning,
  parseOwnRunScopeUnit,
  readRunScopeRecord,
  registerRunScope,
  runScopeUnitName,
  stopRunScope,
  sweepRunScopes,
  type RunScopeContext,
  type SystemctlRunner,
} from "./run-scope.js";

const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";
const RUN_C = "33333333-3333-4333-8333-333333333333";

function fakeSystemd(initialActive: string[], foreign: string[] = []) {
  const active = new Set(initialActive);
  const calls: string[][] = [];
  const runner: SystemctlRunner = async (_cmd, args) => {
    calls.push(args);
    const verb = args[1];
    if (verb === "is-active") {
      return active.has(args[2]!) ? { stdout: "active\n", stderr: "", code: 0 } : { stdout: "inactive\n", stderr: "", code: 3 };
    }
    if (verb === "list-units") {
      return { stdout: [...active, ...foreign].map((u) => `${u} loaded active running x`).join("\n"), stderr: "", code: 0 };
    }
    if (verb === "kill") {
      if (args.includes("--signal=SIGTERM") && stubbornUnits.has(args[3]!)) return { stdout: "", stderr: "", code: 0 };
      active.delete(args[3]!);
      return { stdout: "", stderr: "", code: 0 };
    }
    if (verb === "stop") {
      active.delete(args[2]!);
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };
  const stubbornUnits = new Set<string>();
  return { active, calls, runner, stubbornUnits };
}

describe("run scope lifecycle", () => {
  let dir: string;
  let ctx: RunScopeContext;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "run-scope-"));
    ctx = { instanceId: "default", registryDir: path.join(dir, "run-scopes"), env: {} };
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("names units deterministically and recognises only own-instance units", () => {
    expect(runScopeUnitName("default", RUN_A)).toBe(`paperclip-default-run-${RUN_A}.scope`);
    expect(parseOwnRunScopeUnit(`paperclip-default-run-${RUN_A}.scope`, "default")).toBe(RUN_A);
    expect(parseOwnRunScopeUnit(`paperclip-staging-run-${RUN_A}.scope`, "default")).toBeNull();
    expect(parseOwnRunScopeUnit("paperclipai.service", "default")).toBeNull();
    expect(parseOwnRunScopeUnit("paperclip-default-run-../x.scope", "default")).toBeNull();
    expect(() => runScopeUnitName("default", "../etc")).toThrow();
  });

  it("registers the run-task-unit relation before spawn and wraps the command", async () => {
    const wrapped = await registerRunScope({ ctx, runId: RUN_A, taskId: "task-1", command: "opencode", args: ["run", "x"] });
    const record = await readRunScopeRecord(ctx, RUN_A);
    expect(record).toMatchObject({ runId: RUN_A, taskId: "task-1", unit: wrapped.unit, state: "starting", pid: null });
    expect(wrapped.command).toBe("systemd-run");
    expect(wrapped.args).toContain(`--unit=${wrapped.unit}`);
    expect(wrapped.args.slice(-3)).toEqual(["opencode", "run", "x"]);
    await markRunScopeRunning(ctx, RUN_A, { pid: 42, processGroupId: 42 });
    expect(await readRunScopeRecord(ctx, RUN_A)).toMatchObject({ state: "running", pid: 42, processGroupId: 42 });
  });

  it("finalize stops the unit and removes the record", async () => {
    await registerRunScope({ ctx, runId: RUN_A, command: "x", args: [] });
    const sd = fakeSystemd([runScopeUnitName("default", RUN_A)]);
    const result = await finalizeRunScope(ctx, RUN_A, { runner: sd.runner });
    expect(result.stopped).toBe(true);
    expect(sd.active.size).toBe(0);
    expect(await listRunScopeRecords(ctx)).toEqual([]);
  });

  it("escalates to SIGKILL when SIGTERM does not stop the unit", async () => {
    const unit = runScopeUnitName("default", RUN_A);
    const sd = fakeSystemd([unit]);
    sd.stubbornUnits.add(unit);
    const result = await stopRunScope(ctx, unit, { runner: sd.runner, graceMs: 1, sleep: async () => undefined });
    expect(result).toEqual({ stopped: true, forceKilled: true });
  });

  it("refuses to stop a foreign unit", async () => {
    const sd = fakeSystemd(["paperclipai.service"]);
    const result = await stopRunScope(ctx, "paperclipai.service", { runner: sd.runner });
    expect(result.stopped).toBe(false);
    expect(sd.active.has("paperclipai.service")).toBe(true);
    expect(sd.calls.some((c) => c[1] === "kill" || c[1] === "stop")).toBe(false);
  });

  it("sweep keeps running runs, reaps orphans, crash-after-spawn and stale records, ignores foreign units", async () => {
    for (const id of [RUN_A, RUN_B, RUN_C]) await registerRunScope({ ctx, runId: id, command: "x", args: [] });
    await markRunScopeRunning(ctx, RUN_A, { pid: 1, processGroupId: 1 });
    // RUN_A: running + unit active; RUN_B: record state "starting", unit active, DB says not running;
    // RUN_C: unit already gone (crash between end of run and cleanup).
    const sd = fakeSystemd(
      [runScopeUnitName("default", RUN_A), runScopeUnitName("default", RUN_B)],
      ["user@1000.service", "paperclip-other-run-" + RUN_A + ".scope", "opencode-foreign.scope"],
    );
    const entries = await sweepRunScopes({ ctx, runner: sd.runner, isRunActive: async (id) => id === RUN_A });
    const byRun = Object.fromEntries(entries.map((e) => [e.runId, e.classification]));
    expect(byRun).toEqual({
      [RUN_A]: "kept_active_run",
      [RUN_B]: "stopped_starting_crash",
      [RUN_C]: "removed_stale_record",
    });
    expect(sd.active.has(runScopeUnitName("default", RUN_A))).toBe(true);
    expect(sd.active.has(runScopeUnitName("default", RUN_B))).toBe(false);
    expect((await listRunScopeRecords(ctx)).map((r) => r.runId)).toEqual([RUN_A]);
    // never signalled anything that is not an own scope
    const touched = sd.calls.filter((c) => c[1] === "kill" || c[1] === "stop").map((c) => c.at(-1));
    expect(touched.every((u) => u === runScopeUnitName("default", RUN_B))).toBe(true);
  });

  it("sweep honours keepRunIds for runs adopted while their DB row is not yet running", async () => {
    await registerRunScope({ ctx, runId: RUN_A, command: "x", args: [] });
    const sd = fakeSystemd([runScopeUnitName("default", RUN_A)]);
    const entries = await sweepRunScopes({ ctx, runner: sd.runner, isRunActive: async () => false, keepRunIds: new Set([RUN_A]) });
    expect(entries[0]?.classification).toBe("kept_active_run");
  });
});
