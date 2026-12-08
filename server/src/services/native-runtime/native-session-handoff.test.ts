import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MODEL_HIDDEN_RUN_ID_KEYS } from "@paperclipai/adapter-utils/model-facing-history";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, documents, heartbeatRunEvents, heartbeatRuns, issueComments, issueDocuments, issues, issueThreadInteractions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeSessionHandoff, COMPACT_HANDOFF_MAX_BYTES, handoffAuthor, createNativeSessionHandoffLoader, NATIVE_HANDOFF_MAX_BYTES, renderNativeSessionHandoff } from "./native-session-handoff.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { buildNativeModelEnvelope } from "@paperclipai/paperclip-runner";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

const modelFacingHistorySources = [
  "../../../../packages/shared/src/types/execution-continuation.ts",
  "../execution-continuation.ts",
  "../source-trust.ts",
  "./child-review-outcomes.ts",
  "./native-session-handoff.ts",
];

describe("model-facing history run ids", () => {
  it("decides every run-id field in the sources that feed the continuation and fresh-session history", () => {
    const names = new Set(modelFacingHistorySources.flatMap((source) =>
      readFileSync(new URL(source, import.meta.url), "utf8").match(/\b(?:runId|[a-z][A-Za-z]*RunId)\b/g) ?? []));
    expect([...names].filter((name) => !MODEL_HIDDEN_RUN_ID_KEYS.has(name)).sort()).toEqual([]);
  });

  it("compact handoff (AGE-5957) skips what the wake already carries and stays within about 0.8k tokens", () => {
    const entries = [
      { kind: "original_request", id: "c0", body: "Richiesta originale del task" },
      { kind: "message", id: "wake-comment", body: "GIA-NEL-WAKE" },
      ...Array.from({ length: 20 }, (_, i) => ({ kind: "message", id: `m${i}`, body: "y".repeat(3000) })),
    ];
    const full = renderNativeSessionHandoff({ issueId: "task", generation: 1, omittedEntriesAtLeast: 0, entries });
    const compact = renderNativeSessionHandoff({ issueId: "task", generation: 1, omittedEntriesAtLeast: 0, entries,
      compact: { skipIds: ["wake-comment"] } });
    expect(full).toContain("GIA-NEL-WAKE");
    expect(compact).not.toContain("GIA-NEL-WAKE");
    expect(compact).toContain("Richiesta originale del task");
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(COMPACT_HANDOFF_MAX_BYTES);
    expect(COMPACT_HANDOFF_MAX_BYTES).toBeLessThanOrEqual(600);
    expect(compact).toContain('"truncated":true');
    expect(compact).toContain("pc.commenti");
  });

  it("compact handoff skips the original request (the task context already has the brief) and the kinds listed (AGE-5957 review 3)", () => {
    const entries = [
      { kind: "original_request", id: "c0", body: "RICHIESTA-ORIGINALE-GIA-NEL-TASK" },
      { kind: "message", id: "c1", body: "messaggio utile" },
    ];
    const compact = renderNativeSessionHandoff({ issueId: "task", generation: 1, omittedEntriesAtLeast: 0, entries, compact: { skipIds: [], skipKinds: ["original_request"] } });
    expect(compact).not.toContain("RICHIESTA-ORIGINALE-GIA-NEL-TASK");
    expect(compact).toContain("messaggio utile");
    const pieno = renderNativeSessionHandoff({ issueId: "task", generation: 1, omittedEntriesAtLeast: 0, entries });
    expect(pieno).toContain("RICHIESTA-ORIGINALE-GIA-NEL-TASK");
  });

  it("compact handoff always carries the last resolved decision and the last human message, and points to pc.commenti (AGE-5957 review 5)", () => {
    const entries = [
      { kind: "message", id: "m-agente", author: "agent", body: "risposta lunga dell'agente " + "z".repeat(400) },
      { kind: "message", id: "m-umano", author: "user", body: "ULTIMO-MESSAGGIO-UMANO conferma il piano" },
      { kind: "message", id: "m-vecchio", author: "user", body: "vecchio messaggio umano" },
      { kind: "resolved_interaction", id: "i-ultima", interactionKind: "request_confirmation", body: "ULTIMA-DECISIONE accettata" },
      { kind: "resolved_interaction", id: "i-vecchia", interactionKind: "request_confirmation", body: "decisione vecchia" },
    ];
    const compact = renderNativeSessionHandoff({ issueId: "task", generation: 1, omittedEntriesAtLeast: 0, entries, compact: { skipIds: [], skipKinds: [] } });
    expect(compact).toContain("ULTIMO-MESSAGGIO-UMANO");
    expect(compact).toContain("ULTIMA-DECISIONE");
    expect(compact).toContain("pc.commenti");
    expect(compact).not.toContain("get_task_history");
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(COMPACT_HANDOFF_MAX_BYTES);
  });

  it("compact handoff on realistic rows: slim entries, budget on the real entries, last decision and last human message always in (AGE-5957 review 6)", () => {
    const uuid = () => randomUUID();
    const base = { authorAgentId: null, sourceTrust: null, createdAt: "2026-12-02T10:00:00.000Z", origin: "board", truncated: false };
    const agent = Array.from({ length: 8 }, (_, i) => ({ ...base, kind: "message", id: uuid(), author: "agent", authorAgentId: uuid(), body: `RISPOSTA-AGENTE-${i} ` + "a".repeat(300) }));
    const entries = [
      ...agent,
      { ...base, kind: "message", id: uuid(), author: "user", body: "ULTIMO-UMANO " + "u".repeat(300) },
      { kind: "resolved_interaction", id: uuid(), interactionKind: "request_confirmation", title: "TITOLO-" + "T".repeat(256), body: "ULTIMA-DECISIONE " + "d".repeat(300), truncated: false },
    ];
    const compact = renderNativeSessionHandoff({ issueId: uuid(), generation: 2, omittedEntriesAtLeast: 0, entries, compact: { skipIds: [], skipKinds: [] } });
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(COMPACT_HANDOFF_MAX_BYTES);
    expect(compact).toContain("ULTIMO-UMANO");
    expect(compact).toContain("ULTIMA-DECISIONE");
    expect(compact).not.toContain("createdAt");
    expect(compact).not.toContain("origin");
    expect(compact).not.toContain("sourceTrust");
    expect(compact).not.toContain("T".repeat(60));
    expect(compact).toContain("pc.commenti");
  });

  it("handoff author: only a user comment without a run is human (AGE-5957 review 6)", () => {
    expect(handoffAuthor({ origin: "board", authorAgentId: null, createdByRunId: null })).toBe("user");
    expect(handoffAuthor({ origin: "board", authorAgentId: null, createdByRunId: "run-1" })).toBe("agent");
    expect(handoffAuthor({ origin: "board", authorAgentId: "agent-1", createdByRunId: null })).toBe("agent");
    expect(handoffAuthor({ origin: "fast_response", authorAgentId: null, createdByRunId: null })).toBe("paperclip_receipt");
  });

  it("restores the handoff on fresh bootstrap and resume failure, without replaying it on resume", () => {
    const input = buildNativeExecutionInput({
      companyId: "company", runId: "run", agentId: "agent", normalizedSessionId: "session", conversationMode: true,
      issue: { id: "task", identifier: "BOT-2", title: "Chat", description: null, workMode: "standard" },
      taskPrompt: "GitHub is connected", freshSessionHandoff: "original goal: build the PR review bot", initialCommunicationGuidance: "Lead with the answer",
      workspace: { id: "workspace", cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
      completionContract: { id: "contract", sha256: "a".repeat(64), schemaVersion: "paperclip.run-result.v1", contract: {
        revision: "1", objective: "Build bot", criteria: [{ id: "objective", requirement: "Build bot" }],
      } }, runtimeContext: nativeRuntimeContextFixture(),
    });
    expect(buildNativeModelEnvelope(input).task.prompt).toContain("original goal");
    const resumed = buildNativeModelEnvelope(input, { resumedSession: true });
    expect("task" in resumed && resumed.task.prompt).not.toContain("original goal");
    // The runtime uses the same full envelope if actual recovery fails.
    expect(buildNativeModelEnvelope(input).task.prompt).toContain("Lead with the answer");
  });
});

const swarmRunId = "5a1d0c2e-7f3b-4c41-9b0a-0d3c8e9f1a21";
const reply = "Both requested files have been created in the task folder and verified.";

describe("renderNativeSessionHandoff", () => {
  it("keeps retrievable source ids and names no run ids", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "issue-48",
      generation: null,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "comment-request", body: "Create w1.txt and w2.txt.", author: "user" },
        { kind: "document", id: "document-summary", key: "continuation-summary", body: "# Continuation Summary" },
        { kind: "run_summary", id: swarmRunId, status: "succeeded", body: reply, sourceTrust: null },
        { kind: "agent_reply", id: "11171", runId: swarmRunId, body: reply, sourceTrust: {
          preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceRunId: swarmRunId, sourceAgentId: "agent-1",
        } },
      ],
    });
    expect(packet).not.toContain(swarmRunId);
    expect(packet).not.toContain("11171");
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries.map(({ kind, id }) => [kind, id])).toEqual([
      ["original_request", "comment-request"],
      ["document", "document-summary"],
      ["run_summary", undefined],
      ["agent_reply", undefined],
    ]);
    expect(entries[2]).toMatchObject({ status: "succeeded", body: reply, truncated: false });
    expect(entries[3]!.sourceTrust).toEqual({
      preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceAgentId: "agent-1",
    });
  });

  it("preserves other_agent author labels alongside agent and user entries", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "chat-1",
      generation: 0,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "c-user", body: "Plan the launch", author: "user" },
        { kind: "message", id: "c-peer", body: "PEER NOTE", author: "other_agent", authorAgentId: "agent-peer" },
        { kind: "message", id: "c-own", body: "OWN REPLY", author: "agent", authorAgentId: "agent-self" },
      ],
    });
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "c-user", author: "user", body: "Plan the launch" }),
      expect.objectContaining({ id: "c-peer", author: "other_agent", authorAgentId: "agent-peer", body: "PEER NOTE" }),
      expect.objectContaining({ id: "c-own", author: "agent", authorAgentId: "agent-self", body: "OWN REPLY" }),
    ]));
  });
});
