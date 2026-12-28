import { describe, expect, it } from "vitest";
import { runModelSnapshot } from "./run-model-snapshot.js";

describe("run model snapshot", () => {
  it("uses the native fallback instead of the requested model", () => {
    expect(runModelSnapshot({
      adapterType: "paperclip_runner", agentRole: "engineer",
      config: { provider: "codex", model: "gpt-requested" },
      nativeProvider: { kind: "codex", model: "gpt-compatible" },
      executionState: null, context: {},
    })).toMatchObject({ providerSnapshot: "openai", modelSnapshot: "gpt-compatible", taskPhaseSnapshot: "development" });
  });

  it.each([
    ["engineer", { currentStageType: "review" }, {}, "review"],
    ["engineer", null, { nativeReviewInteractionId: "review-id" }, "review"],
    ["qa", null, {}, "qa"],
    ["merge-deploy", null, {}, "release"],
  ])("records %s in the appropriate task phase", (agentRole, executionState, context, taskPhaseSnapshot) => {
    expect(runModelSnapshot({
      adapterType: "claude_local", agentRole, config: { model: "claude-sonnet-5" },
      executionState, context,
    })).toMatchObject({ providerSnapshot: "anthropic", modelSnapshot: "claude-sonnet-5", taskPhaseSnapshot });
  });
});
