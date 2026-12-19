export type TaskRunPhase = "development" | "review" | "qa" | "release";

type ProviderInput = {
  kind: string;
  model?: string | null;
  agent?: string;
};

function value(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function providerForModel(model: string | null): string | null {
  if (!model?.includes("/")) return null;
  return value(model.slice(0, model.indexOf("/")));
}

function providerForAdapter(adapterType: string): string | null {
  const provider: Record<string, string> = {
    codex_local: "openai",
    claude_local: "anthropic",
    gemini_local: "google",
    grok_local: "xai",
    kimi_local: "moonshot",
    pi_local: "pi",
  };
  return provider[adapterType] ?? null;
}

function providerForNative(provider: ProviderInput): string | null {
  const kind = provider.kind === "acpx" ? provider.agent : provider.kind;
  if (!kind) return null;
  return ({ codex: "openai", claude: "anthropic", gemini: "google", grok: "xai" } as Record<string, string>)[kind] ?? kind;
}

export function taskRunPhase(input: {
  agentRole: string;
  executionState: unknown;
  context: Record<string, unknown>;
}): TaskRunPhase {
  if (value(input.context.nativeReviewInteractionId)) return "review";
  const state = input.executionState && typeof input.executionState === "object"
    ? input.executionState as Record<string, unknown> : {};
  if (state.currentStageType === "review") return "review";
  const role = input.agentRole.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (["qa", "quality_assurance", "tester"].includes(role)) return "qa";
  if (["release", "deployment", "merge_deploy", "merge_and_deploy", "release_manager"].includes(role)) return "release";
  return "development";
}

/** Record only public routing facts; never persist the resolved adapter config. */
export function runModelSnapshot(input: {
  adapterType: string;
  agentRole: string;
  config: Record<string, unknown>;
  nativeProvider?: ProviderInput | null;
  executionState: unknown;
  context: Record<string, unknown>;
}) {
  const model = input.nativeProvider ? value(input.nativeProvider.model) : value(input.config.model);
  const configuredProvider = value(input.config.provider);
  const provider = providerForModel(model)
    ?? (input.nativeProvider ? providerForNative(input.nativeProvider) : null)
    ?? (configuredProvider ? providerForNative({ kind: configuredProvider, agent: value(input.config.acpxAgent) ?? undefined }) : null)
    ?? providerForAdapter(input.adapterType);
  return {
    adapterTypeSnapshot: input.adapterType,
    providerSnapshot: provider,
    modelSnapshot: model,
    taskPhaseSnapshot: taskRunPhase(input),
  };
}
