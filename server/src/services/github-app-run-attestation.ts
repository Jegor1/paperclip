import type { Db } from "@paperclipai/db";
import { captureRunIdentity } from "./run-identity.js";
import { boundRunIssueId } from "./run-task-binding.js";
import { assertRunSourcesUnchanged } from "./heartbeat/github-app-run-sources.js";
import type { GitHubAppRunRoute, GitHubAppRunSource } from "./github-app-run-routing.js";

/**
 * Server-owned attestation for a single broker channel. The broker request
 * contains neither a run ID nor an arbitrary source digest; its private
 * controller channel invokes this closure for the run it was created for.
 */
export function createGitHubAppRunAttestor(
  db: Db,
  binding: {
    companyId: string;
    agentId: string;
    runId: string;
    issueId: string;
    selected: GitHubAppRunSource;
  },
): () => Promise<GitHubAppRunRoute> {
  if (!Object.isFrozen(binding.selected) || !Object.isFrozen(binding.selected.inventory) ||
      !Object.isFrozen(binding.selected.route) ||
      !Object.isFrozen(binding.selected.route.permissions)) {
    throw new Error("GitHub App run source must be frozen before broker attestation");
  }
  const { companyId, agentId, runId, issueId, selected } = binding;
  if (selected.route.companyId !== companyId || selected.route.agentId !== agentId) {
    throw new Error("GitHub App route identity differs from bound run");
  }
  return async () => {
    const identity = await captureRunIdentity(db, {
      companyId, agentId, runId,
    }, { readScope: "github_credentials" });
    if (boundRunIssueId(identity.run) !== issueId) {
      throw new Error("GitHub App run task identity changed");
    }
    await assertRunSourcesUnchanged(db, {
      companyId, issueId, selected,
    });
    return selected.route;
  };
}
