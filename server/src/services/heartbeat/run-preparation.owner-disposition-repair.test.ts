import { describe, expect, it, vi } from "vitest";
import { issueRecoveryActions, type Db } from "@paperclipai/db";
import { renderPaperclipWakePrompt, stringifyPaperclipWakePayload } from "@paperclipai/adapter-utils/server-utils";
import { buildPaperclipWakePayload } from "./run-preparation.js";
import { LEGACY_DISPOSITION_REPAIR_INSTRUCTION } from "../recovery/legacy-continuation.js";

const issueSummary = { id: "task-1", identifier: "TEST-1", title: "Record the governance act", description: "Record the act.", status: "in_progress", priority: "high", workMode: "standard" };

function recoveryAction(overrides: Record<string, unknown> = {}) {
  return {
    id: "action-1", companyId: "company-1", kind: "deliberate_wait_without_target", cause: "deliberate_wait_without_target",
    status: "active", ownerType: "agent", ownerAgentId: "owner-1", previousOwnerAgentId: "owner-1", returnOwnerAgentId: "owner-1",
    attemptCount: 2, maxAttempts: 5, nextAction: null, evidence: {}, ...overrides,
  };
}

async function buildWake(action: Record<string, unknown>, agentId: string, contextOverrides: Record<string, unknown> = {}) {
  const db = {
    select: vi.fn(() => ({
      from: (table: unknown) => ({ where: () => Promise.resolve(table === issueRecoveryActions ? [action] : []) }),
    })),
  } as unknown as Db;
  return buildPaperclipWakePayload({
    db, companyId: "company-1", agentId, issueSummary,
    contextSnapshot: {
      issueId: issueSummary.id, wakeReason: "issue_disposition_repair", retryReason: "issue_disposition_repair",
      recoveryActionId: action.id, legacyDispositionEpisode: { id: "episode-1", attempt: 2, maxAttempts: 5 },
      dispositionRepairAttempt: 2, dispositionRepairMaxAttempts: 5, retryOfRunId: "source-run",
      dispositionRepairInstruction: LEGACY_DISPOSITION_REPAIR_INSTRUCTION, ...contextOverrides,
    },
  } as Parameters<typeof buildPaperclipWakePayload>[0]);
}

describe("owner disposition repair prompt (AGE-14431)", () => {
  it("lets the assignee do the work instead of the recovery-owner hand-back contract", async () => {
    const wake = await buildWake(recoveryAction(), "owner-1");
    const serialized = JSON.parse(stringifyPaperclipWakePayload(wake)!);
    expect(serialized.recovery ?? null).toBeNull();
    const prompt = renderPaperclipWakePrompt(serialized);
    expect(prompt).not.toContain("Recovery contract");
    expect(prompt).not.toContain("You DO NOT do the work");
    expect(prompt).toContain("do the work now in this run");
    expect(prompt).toContain("Setting the task back to todo is not a next execution path");
  });

  it("keeps the assignee repair instruction after a connection-pool retry", async () => {
    const wake = await buildWake(recoveryAction(), "owner-1", {
      wakeReason: "ai_connection_pool_retry", retryReason: "ai_connection_pool_wait", retryOfRunId: "unstarted-repair-run",
    });
    const serialized = JSON.parse(stringifyPaperclipWakePayload(wake)!);
    expect(serialized.recovery ?? null).toBeNull();
    expect(serialized.dispositionRepair).toMatchObject({ instruction: LEGACY_DISPOSITION_REPAIR_INSTRUCTION });
    const prompt = renderPaperclipWakePrompt(serialized);
    expect(prompt).not.toContain("Recovery contract");
    expect(prompt).toContain("do the work now in this run");
  });

  it("keeps the recovery-owner contract for a different recovery owner", async () => {
    const wake = await buildWake(recoveryAction({ ownerAgentId: "manager-1" }), "manager-1");
    expect(wake?.recovery).toMatchObject({ cause: "deliberate_wait_without_target" });
    const wakeForOther = await buildWake(recoveryAction(), "manager-1");
    expect(wakeForOther?.recovery).toMatchObject({ cause: "deliberate_wait_without_target" });
  });

  it("keeps the recovery contract when the wake is not a disposition repair", async () => {
    const wake = await buildWake(recoveryAction(), "owner-1", { legacyDispositionEpisode: null, retryReason: null, wakeReason: "stranded_issue_recovery" });
    expect(wake?.recovery).toMatchObject({ cause: "deliberate_wait_without_target" });
  });
});
