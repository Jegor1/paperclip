import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

vi.mock("@paperclipai/adapter-utils/execution-target", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, runAdapterExecutionTargetProcess: vi.fn() };
});

import { ensureRemoteOpenCodeModelConfiguredAndAvailable, execute } from "./execute.js";
import { runAdapterExecutionTargetProcess } from "@paperclipai/adapter-utils/execution-target";
import type { AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";

const runProcessMock = vi.mocked(runAdapterExecutionTargetProcess);

async function createSkillDir(root: string, name: string): Promise<string> {
  const skillDir = path.join(root, name);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, "SKILL.md"), `# ${name}\n`, "utf8");
  return skillDir;
}

function probeResult(overrides: Record<string, unknown>) {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
    ...overrides,
  } as never;
}

describe("OpenCode local skill injection", () => {
  let configHome: string;

  beforeEach(async () => {
    configHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-test-config-"));
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(configHome, { recursive: true, force: true });
  });

  it.each([false, true])("keeps chat policy with a legacy OpenCode prompt (custom=%s)", async (custom) => {
    const commandPath = path.join(configHome, "fake-opencode");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(probeResult({ stdout: JSON.stringify({
      type: "text", sessionID: "chat-session", part: { text: "Reply" },
    }) }));
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    let prompt = "";
    const result = await execute({
      runId: "chat-run",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
        ...(custom ? { promptTemplate: "Custom agent instruction." } : {}),
      },
      context: {
        conversationMode: true,
        paperclipTaskMarkdown: directive,
        paperclipWake: {
          reason: "issue_commented", issue: { id: "chat-1", status: "in_progress", workMode: "planning" },
          interactionKind: "request_confirmation", interactionStatus: "accepted",
        },
      },
      onLog: async () => {},
      onMeta: async (meta) => { prompt = String(meta.prompt ?? ""); },
    });
    expect(result.exitCode).toBe(0);
    expect(prompt).toContain(directive);
    expect(prompt).toContain(custom ? "Custom agent instruction." : "You are agent agent-1");
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("Create child issues");
  });

  it("marks the completed final reply in resultJson only when the run succeeds", async () => {
    const commandPath = path.join(configHome, "fake-opencode-final");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const event = (type: string, part: Record<string, unknown>) => JSON.stringify({ type, sessionID: "final-session", part });
    const stdout = [
      event("text", { messageID: "msg_1", text: "I'll check the task list." }),
      event("step_finish", { messageID: "msg_1", reason: "tool-calls" }),
      event("text", { messageID: "msg_2", text: "All tasks are up to date." }),
      event("step_finish", { messageID: "msg_2", reason: "stop" }),
    ].join("\n");
    const run = () => execute({
      runId: "final-run",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
      context: {},
      onLog: async () => {},
    });

    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(probeResult({ stdout }));
    const succeeded = await run();
    expect(succeeded.summary).toBe("I'll check the task list.\n\nAll tasks are up to date.");
    expect(succeeded.resultJson?.finalResponse).toEqual({ disposition: "final", text: "All tasks are up to date." });

    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(probeResult({ stdout, exitCode: 1 }));
    const failed = await run();
    expect(failed.exitCode).toBe(1);
    expect(failed.resultJson?.finalResponse).toBeUndefined();

    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(probeResult({ stdout, exitCode: null, signal: "SIGTERM" }));
    const signalled = await run();
    expect(signalled.signal).toBe("SIGTERM");
    expect(signalled.resultJson?.finalResponse).toBeUndefined();
  });

  it("delivers assignment context on an ordinary task turn and rebuilds it after resume fallback", async () => {
    const commandPath = path.join(configHome, "fake-opencode-context");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const prompts: string[] = [];
    runProcessMock
      .mockReset()
      .mockResolvedValueOnce(probeResult({ stdout: JSON.stringify({ type: "error", error: "unknown session" }) }))
      .mockResolvedValueOnce(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "fresh", part: { text: "done" } }) }));
    await execute({
      runId: "run-context-fallback",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: "previous", sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
      context: createPromptContextFixture(),
      onLog: async () => {},
      onMeta: async (meta) => { prompts.push(String(meta.prompt ?? "")); },
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("## Compact assignment");
    expect(prompts[1]).toContain("## Owned assignment");
    for (const prompt of prompts) expect(prompt).not.toContain("Execution contract:");
    expect(prompts[1]).toContain("You are agent agent-1 (OpenCode).");
    expect(prompts[1]).toContain("Connection tools:");
  });

  it.each([false, true])("compactWake=%s controls the continuation evidence in the prompt (AGE-5957)", async (compactWake) => {
    const commandPath = path.join(configHome, "fake-opencode-compact");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset().mockResolvedValue(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { text: "ok" } }) }));
    let prompt = "";
    await execute({
      runId: "run-compact",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" }, ...(compactWake ? { compactWake: true } : {}) },
      context: {
        paperclipWake: {
          reason: "issue_commented", issue: { id: "issue-1", identifier: "PAP-1", title: "T", description: null },
          comments: [], commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, fallbackFetchNeeded: false,
          executionContinuation: { version: 1, companyId: "company-1", issueId: "issue-1", trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
            originCommentIds: [], objective: "Continue.", messages: [], interactionOutcomes: [], completedWork: { summary: "LAVORO-GIA-FATTO" },
            unresolvedInteractionIds: [], coverage: { kind: "full_task_history", throughCommentId: null, summaryThroughCommentId: null } },
        },
      },
      onLog: async () => {},
      onMeta: async (meta) => { prompt = String(meta.prompt ?? ""); },
    });
    expect(prompt.includes("Untrusted continuation evidence")).toBe(!compactWake);
    expect(prompt).toContain("LAVORO-GIA-FATTO");
  });

  it.each([false, true])("compactWake=%s leaves the session handoff note as the server composed it (one cut, at the source) (AGE-5957 review 5)", async (compactWake) => {
    const commandPath = path.join(configHome, "fake-opencode-handoff");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset().mockResolvedValue(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { text: "ok" } }) }));
    let prompt = "";
    await execute({
      runId: "run-handoff",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" }, ...(compactWake ? { compactWake: true } : {}) },
      context: { ...createPromptContextFixture(), paperclipSessionHandoffMarkdown: "RIASSUNTO-INIZIO " + "r".repeat(600) + " RIASSUNTO-FINE" },
      onLog: async () => {},
      onMeta: async (meta) => { prompt = String(meta.prompt ?? ""); },
    });
    expect(prompt).toContain("RIASSUNTO-INIZIO");
    expect(prompt).toContain("RIASSUNTO-FINE");
  });

  it("injects the project card after the task context, only when the context carries one (AGE-5957)", async () => {
    const commandPath = path.join(configHome, "fake-opencode-scheda");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset().mockResolvedValue(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { text: "ok" } }) }));
    const prompts: string[] = [];
    for (const scheda of ["# Scheda progetto: PROVA\n- Repo: X", ""]) {
      await execute({
        runId: "run-scheda",
        agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" } },
        context: { ...createPromptContextFixture(), ...(scheda ? { paperclipProjectCard: scheda } : {}) },
        onLog: async () => {},
        onMeta: async (meta) => { prompts.push(String(meta.prompt ?? "")); },
      });
    }
    expect(prompts[0]).toContain("Scheda progetto: PROVA");
    expect(prompts[1]).not.toContain("Scheda progetto");
  });

  it("prompt budget (AGE-5957 review 6): composed prompt with the biggest card stays within the budget, cutting in the fixed order, never the human message or the Verifica", async () => {
    const commandPath = path.join(configHome, "fake-opencode-budget");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset().mockResolvedValue(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { text: "ok" } }) }));
    const verifica = "## Verifica\n- PROVA 1: condizione da non perdere";
    const marcatoreUmano = "DIREZIONE-UMANA " + "h".repeat(500);
    const wake = {
      reason: "issue_commented", issue: { id: "i1", identifier: "T-1", title: "T", description: "Brief " + "b".repeat(2000) + "\n\n" + verifica },
      comments: [], commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, fallbackFetchNeeded: false,
      executionContinuation: { version: 1, companyId: "c", issueId: "i1", trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null }, originCommentIds: [], objective: "x",
        messages: [
          { id: "m1", authorType: "agent", authorId: "a", createdByRunId: null, body: "AGENTE-1 " + "g".repeat(290), createdAt: "2026-12-02T10:00:00.000Z", updatedAt: "2026-12-02T10:00:00.000Z", deleted: false, sourceTrust: null },
          { id: "m2", authorType: "user", authorId: "u", createdByRunId: null, body: marcatoreUmano, createdAt: "2026-12-02T10:01:00.000Z", updatedAt: "2026-12-02T10:01:00.000Z", deleted: false, sourceTrust: null },
        ],
        interactionOutcomes: [], completedWork: null, unresolvedInteractionIds: [], coverage: { kind: "full_task_history", throughCommentId: null, summaryThroughCommentId: null } },
    };
    const taskMd = "Paperclip task context:\nIssue description:\n```text\nBrief " + "b".repeat(2000) + "\n\n" + verifica + "\n```\n";
    const card = "# Scheda progetto: GRANDE\n" + "- riga lunga lunga lunga lunga lunga lunga\n".repeat(25);
    const run = async (budget: number | undefined) => {
      let prompt = "";
      await execute({
        runId: "run-budget",
        agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" }, compactWake: true, ...(budget ? { promptBudgetTokens: budget } : {}) },
        context: { paperclipWake: wake, paperclipTaskMarkdown: taskMd, paperclipProjectCard: card, paperclipProjectCardFile: "/home/agenzia/infra/progetti/grande.md",
          paperclipSessionHandoffMarkdown: "NOTA-DI-SESSIONE " + "n".repeat(300) },
        onLog: async () => {},
        onMeta: async (meta) => { prompt = String(meta.prompt ?? ""); },
      });
      return prompt;
    };
    const largo = await run(100000);
    expect(largo).toContain("Scheda progetto: GRANDE");
    expect(largo).toContain("NOTA-DI-SESSIONE");
    const stretto = await run(700);
    expect(stretto).toContain(marcatoreUmano);
    expect(stretto).toContain("PROVA 1: condizione da non perdere");
    expect(stretto).toContain("/home/agenzia/infra/progetti/grande.md");
    expect(stretto).not.toContain("Scheda progetto: GRANDE");
    expect(stretto).not.toContain("NOTA-DI-SESSIONE");
    expect(stretto.length).toBeLessThan(largo.length);
  });

  it("prompt budget covers the fresh handoff and the communication guide too (AGE-5957 review 7)", async () => {
    const commandPath = path.join(configHome, "fake-opencode-budget2");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    runProcessMock.mockReset().mockResolvedValue(probeResult({ stdout: JSON.stringify({ type: "text", sessionID: "s", part: { text: "ok" } }) }));
    const verifica = "## Verifica\n- PROVA 1: condizione da non perdere";
    const taskMd = "Paperclip task context:\nIssue description:\n```text\nBrief breve\n\n" + verifica + "\n```\n";
    const logs: string[] = [];
    let metrics: Record<string, number> = {};
    const run = async (budget: number) => {
      let prompt = "";
      await execute({
        runId: "run-budget2",
        agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command: commandPath, cwd: configHome, model: "openai/gpt-5", env: { OPENCODE_ALLOW_ALL_MODELS: "1" }, compactWake: true, promptBudgetTokens: budget },
        context: { paperclipTaskMarkdown: taskMd,
          paperclipTaskCommunicationGuidance: "GUIDA-FAST-RESPONSE " + "g".repeat(1500),
          paperclipSessionHandoffMarkdown: "NOTA-ROTAZIONE " + "n".repeat(400) },
        getFreshSessionHandoff: async () => "HANDOFF-FRESCO " + "f".repeat(2000),
        onLog: async (_stream: string, chunk: string) => { logs.push(chunk); },
        onMeta: async (meta: AdapterInvocationMeta) => { prompt = String(meta.prompt ?? ""); metrics = (meta.promptMetrics ?? {}) as Record<string, number>; },
      } as never);
      return prompt;
    };
    const largo = await run(100000);
    expect(largo).toContain("HANDOFF-FRESCO");
    expect(largo).toContain("GUIDA-FAST-RESPONSE");
    expect(logs.join("")).not.toContain("prompt ceiling");
    expect(metrics.promptCuts).toBe(0);
    logs.length = 0;
    const stretto = await run(300);
    // cuts (and an overshoot, if the ceiling cannot be met) go to the run log and to promptMetrics (review 8)
    expect(logs.join("")).toContain("prompt ceiling");
    expect(logs.join("")).toContain("handoff");
    expect(metrics.promptCuts).toBeGreaterThan(0);
    expect(metrics.promptBudgetTokens).toBe(300);
    expect(typeof metrics.promptEstimatedTokens).toBe("number");
    expect([0, 1]).toContain(metrics.promptOverBudget);
    expect(stretto).not.toContain("HANDOFF-FRESCO");
    expect(stretto).not.toContain("GUIDA-FAST-RESPONSE");
    expect(stretto).toContain("PROVA 1: condizione da non perdere");
    expect(stretto.length).toBeLessThan(largo.length - 3000);
  });

  it("injects runtime skills into the configured child HOME", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-configured-home-"));
    const processHome = path.join(root, "process-home");
    const configuredHome = path.join(root, "configured-home");
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    const skillSource = await createSkillDir(path.join(root, "runtime-skills"), "paperclip");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(commandPath, 0o755);

    const previousHome = process.env.HOME;
    process.env.HOME = processHome;
    runProcessMock.mockReset();
    runProcessMock.mockResolvedValueOnce(probeResult({
      stdout: JSON.stringify({
        type: "text",
        sessionID: "session-configured-home",
        part: { text: "done" },
      }),
    }));

    try {
      const result = await execute({
        runId: "run-configured-home",
        agent: {
          id: "agent-1",
          companyId: "company-1",
          name: "OpenCode Coder",
          adapterType: "opencode_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: commandPath,
          cwd: workspace,
          model: "openai/gpt-5",
          env: {
            HOME: configuredHome,
            OPENCODE_ALLOW_ALL_MODELS: "1",
          },
          paperclipRuntimeSkills: [{
            key: "paperclipai/paperclip/paperclip",
            runtimeName: "paperclip",
            source: skillSource,
          }],
          promptTemplate: "Follow the paperclip heartbeat.",
        },
        context: {},
        authToken: "run-jwt-token",
        onLog: async () => {},
      });

      expect(result.exitCode).toBe(0);
      const installedSkill = path.join(configuredHome, ".claude", "skills", "paperclip");
      expect((await fs.lstat(installedSkill)).isSymbolicLink()).toBe(true);
      expect(await fs.realpath(installedSkill)).toBe(await fs.realpath(skillSource));
      await expect(fs.lstat(path.join(processHome, ".claude", "skills", "paperclip"))).rejects.toThrow();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("preserves API billing in streamed usage and final results without leaking keys (timedOut=%s)", async (timedOut) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-openrouter-"));
    const workspace = path.join(root, "workspace");
    const commandPath = path.join(root, "opencode");
    const apiKey = "openrouter-test-secret";
    const model = "openrouter/anthropic/claude-sonnet-4.5";
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(commandPath, 0o755);
    runProcessMock.mockReset();
    const usageLine = JSON.stringify({ type: "step_finish", sessionID: "session-openrouter",
      part: { cost: 0.0025, tokens: { input: 10, output: 2, cache: { read: 100, write: 0 } } } });
    runProcessMock.mockImplementationOnce(async (...args) => {
      await args[4].onLog("stdout", `${usageLine}\n`);
      return probeResult({ stdout: usageLine, timedOut, exitCode: timedOut ? 143 : 0, signal: timedOut ? "SIGTERM" : null });
    });
    const logs: string[] = [];
    const metadata: unknown[] = [];
    const onUsage = vi.fn();

    try {
      const result = await execute({
        runId: "run-openrouter",
        agent: {
          id: "agent-openrouter",
          companyId: "company-1",
          name: "OpenRouter Coder",
          adapterType: "opencode_local",
          adapterConfig: {},
        },
        runtime: {
          sessionId: null,
          sessionParams: null,
          sessionDisplayId: null,
          taskKey: null,
        },
        config: {
          command: commandPath,
          cwd: workspace,
          model,
          env: {
            OPENROUTER_API_KEY: apiKey,
            OPENCODE_ALLOW_ALL_MODELS: "1",
          },
          promptTemplate: "Run the task.",
        },
        context: {},
        authToken: "run-jwt-token",
        onUsage,
        onLog: async (_stream, chunk) => {
          logs.push(chunk);
        },
        onMeta: async (value) => {
          metadata.push(value);
        },
      });

      expect(result.exitCode).toBe(timedOut ? 143 : 0);
      expect(result.usageComplete).toBe(!timedOut);
      expect(result.model).toBe(model);
      expect(result.billingType).toBe("metered_api");
      expect(result.biller).toBe("openrouter");
      expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ billingType: "metered_api", biller: "openrouter", model, complete: false }));
      expect(onUsage).toHaveBeenLastCalledWith(expect.objectContaining({ billingType: "metered_api", biller: "openrouter", model, complete: !timedOut }));
      const executionCall = runProcessMock.mock.calls.at(-1)!;
      expect(executionCall[3]).toContain("--model");
      expect(executionCall[3]).toContain(model);
      expect((executionCall[4] as { env: Record<string, string> }).env.OPENROUTER_API_KEY).toBe(apiKey);
      expect(JSON.stringify({ logs, metadata, result })).not.toContain(apiKey);
      expect(JSON.stringify(metadata)).toContain('"OPENROUTER_API_KEY":"***REDACTED***"');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("ensureRemoteOpenCodeModelConfiguredAndAvailable", () => {
  afterEach(() => {
    delete process.env.OPENCODE_ALLOW_ALL_MODELS;
  });

  // The remote/sandbox execution path must honour OPENCODE_ALLOW_ALL_MODELS just
  // like the local path: gateway-routed models (e.g. anthropic/<gateway>/<model>
  // via Bifrost) never appear in `opencode models`, so the availability probe
  // must be skipped. The early return happens before the executionTarget is ever
  // touched, so a bogus target proves the probe was not run.
  const bogusTarget = {} as never;

  it("skips the remote availability probe when OPENCODE_ALLOW_ALL_MODELS is set in the run env", async () => {
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-1",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        cwd: "/tmp",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).resolves.toBeUndefined();
  });

  it("honours OPENCODE_ALLOW_ALL_MODELS from the process env", async () => {
    process.env.OPENCODE_ALLOW_ALL_MODELS = "1";
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-2",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "anthropic/tensorix/deepseek/deepseek-chat-v3.1",
        cwd: "/tmp",
        env: {},
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).resolves.toBeUndefined();
  });

  it("still enforces provider/model format even when the bypass flag is set", async () => {
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({
        runId: "run-3",
        executionTarget: bogusTarget,
        command: "opencode",
        model: "",
        cwd: "/tmp",
        env: { OPENCODE_ALLOW_ALL_MODELS: "true" },
        timeoutSec: 30,
        graceSec: 5,
      }),
    ).rejects.toThrow();
  });
});

describe("ensureRemoteOpenCodeModelConfiguredAndAvailable — probe is non-fatal when it cannot run", () => {
  const target = { kind: "remote", transport: "ssh" } as never;
  const base = {
    runId: "run-probe",
    executionTarget: target,
    command: "opencode",
    cwd: "/tmp",
    env: {} as Record<string, string>,
    timeoutSec: 30,
    graceSec: 5,
  };

  beforeEach(() => {
    runProcessMock.mockReset();
  });

  it("proceeds when the remote probe exits non-zero (e.g. a transient `Unexpected error`)", async () => {
    runProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 1, stderr: "Unexpected error" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("proceeds when the remote probe times out", async () => {
    runProcessMock.mockResolvedValueOnce(probeResult({ timedOut: true, exitCode: null }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("proceeds when the remote probe returns no models", async () => {
    runProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 0, stdout: "" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).resolves.toBeUndefined();
  });

  it("still rejects when the probe succeeds but the configured model is absent (guard retained)", async () => {
    runProcessMock.mockResolvedValueOnce(probeResult({ exitCode: 0, stdout: "openai/gpt-4.1\n" }));
    await expect(
      ensureRemoteOpenCodeModelConfiguredAndAvailable({ ...base, model: "openai/gpt-5" }),
    ).rejects.toThrow("Configured OpenCode model is unavailable on the remote execution target");
  });
});

describe("OpenCode local network sandbox (AGE-11311)", () => {
  let configHome: string;
  let commandPath: string;

  beforeEach(async () => {
    configHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-netns-test-config-"));
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
    commandPath = path.join(configHome, "fake-opencode-netns");
    await fs.writeFile(commandPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(configHome, { recursive: true, force: true });
  });

  async function runWithNetworkConfig(networkConfig: Record<string, unknown>) {
    vi.stubEnv("PAPERCLIP_API_URL", "http://paperclip.test:3100");
    runProcessMock.mockReset();
    runProcessMock.mockResolvedValue(probeResult({ stdout: JSON.stringify({
      type: "text", sessionID: "netns-session", part: { text: "done" },
    }) }));
    const logs: string[] = [];
    const result = await execute({
      runId: "netns-run",
      agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: {
        command: commandPath, cwd: configHome, model: "openai/gpt-5",
        env: { OPENCODE_ALLOW_ALL_MODELS: "1" },
        ...networkConfig,
      },
      context: createPromptContextFixture(),
      onLog: async (_stream: string, line: string) => { logs.push(line); },
      onMeta: async () => {},
    });
    const lastCall = runProcessMock.mock.calls.at(-1);
    return { result, logs, options: (lastCall?.[4] ?? {}) as { localProcessSandbox?: Record<string, unknown> | null } };
  }

  it("confines the run process with the allowlist network sandbox when networkScope=allowlist", async () => {
    const { result, logs, options } = await runWithNetworkConfig({
      networkScope: "allowlist",
      networkAllowlist: ["192.168.1.219:8080"],
    });
    expect(result.exitCode).toBe(0);
    expect(options.localProcessSandbox).toMatchObject({
      networkScope: "allowlist",
      networkAllowlist: ["192.168.1.219:8080"],
      workspaceDir: configHome,
      command: "bwrap",
    });
    expect(options.localProcessSandbox?.networkTrustedUrls).toContain("http://paperclip.test:3100");
    expect(logs.join("")).toContain("Confining OpenCode with allowlist network scope.");
  });

  it("confines the run process with the deny network sandbox when networkScope=deny", async () => {
    const { options } = await runWithNetworkConfig({ networkScope: "deny" });
    expect(options.localProcessSandbox).toMatchObject({
      networkScope: "deny",
      networkAllowlist: [],
      command: "bwrap",
    });
  });

  it("leaves the run process unsandboxed when networkScope is not set", async () => {
    const { options } = await runWithNetworkConfig({});
    expect(options.localProcessSandbox).toBeNull();
  });

  it("rejects an invalid networkScope before spawning", async () => {
    await expect(runWithNetworkConfig({ networkScope: "sometimes" })).rejects.toThrow(
      'networkScope must be "deny" or "allowlist".',
    );
    expect(runProcessMock).not.toHaveBeenCalled();
  });
});
