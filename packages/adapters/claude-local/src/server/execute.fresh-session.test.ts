import { beforeEach, describe, expect, it, vi } from "vitest";

const SESSION = "11111111-2222-4333-8444-555555555555";

const {
  runAdapterExecutionTargetProcess,
} = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

const result = (over: Record<string, unknown>) => ({
  exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", pid: 123,
  startedAt: new Date().toISOString(), ...over,
});
const line = (o: unknown) => JSON.stringify(o);
const okStdout = [
  line({ type: "system", subtype: "init", session_id: "fresh-session", model: "claude-sonnet" }),
  line({ type: "result", subtype: "success", is_error: false, session_id: "fresh-session", result: "hello", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
].join("\n");
const unknownSessionStdout = line({
  type: "result", subtype: "error_during_execution", is_error: true, session_id: SESSION,
  result: `No conversation found with session ID: ${SESSION}`, errors: [`No conversation found with session ID: ${SESSION}`],
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";

function buildContext(config: Record<string, unknown> = {}) {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: SESSION,
      sessionParams: { sessionId: SESSION },
      sessionDisplayId: SESSION,
      taskKey: null,
    },
    config,
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

describe("claude_local fresh session after an unknown resume (AGE-11875 H5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runAdapterExecutionTargetProcess.mockReset();
  });

  const argvOf = (call: number) => (runAdapterExecutionTargetProcess.mock.calls[call]?.[3] ?? []) as string[];

  it("retries without --resume and clears the session when claude exits 0 with is_error", async () => {
    runAdapterExecutionTargetProcess
      .mockResolvedValueOnce(result({ exitCode: 0, stdout: unknownSessionStdout }))
      .mockResolvedValueOnce(result({ exitCode: 0, stdout: okStdout }));

    const res = await execute(buildContext({ engine: "cli" }) as never);

    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(2);
    expect(argvOf(0)).toContain("--resume");
    expect(argvOf(1)).not.toContain("--resume");
    expect(res.errorMessage ?? null).toBeNull();
  });

  it("clears the session when the retried attempt still fails", async () => {
    runAdapterExecutionTargetProcess
      .mockResolvedValueOnce(result({ exitCode: 0, stdout: unknownSessionStdout }))
      .mockResolvedValueOnce(result({ exitCode: 0, stdout: unknownSessionStdout }));
    const res = await execute(buildContext({ engine: "cli" }) as never);
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(2);
    expect(res.clearSession).toBe(true);
  });

  it("reports unparseable output with exit 0 as the transient claude_output_unparseable and clears the resumed session", async () => {
    runAdapterExecutionTargetProcess.mockResolvedValue(result({ exitCode: 0, stdout: "garbage that is not stream-json" }));

    const res = await execute(buildContext({ engine: "cli" }) as never);

    expect(res.errorCode).toBe("claude_output_unparseable");
    expect(res.clearSession).toBe(true);
  });
});
