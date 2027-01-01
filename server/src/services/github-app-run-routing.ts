/** Review-only GitHub App route selection. No credential is read or emitted here. */
export type GitHubAppRunRoute = {
  readonly companyId: string;
  readonly agentId: string;
  readonly repository: string;
  readonly app: string;
  readonly appId: number;
  readonly installationId: number;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
};

export type GitHubAppRunSource = {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly executionWorkspaceId: string | null;
  readonly sourceIssueId: string | null;
  readonly bindingRevision: number;
  readonly requestedWorkspaceId: string | null;
  readonly selectionFingerprint: string;
  readonly inventory: readonly string[];
  readonly repoUrl: string;
  readonly repoRef: string | null;
  readonly route: GitHubAppRunRoute;
};

export type GitHubAppIssueSource = {
  projectId: string | null;
  projectWorkspaceId: string | null;
  executionWorkspaceId?: string | null;
  workspaceBindingRevision?: number;
  workspaceSelection: { selection?: { kind: string; projectWorkspaceId?: string; workspaceId?: string } } | null;
};

export type GitHubAppExecutionSource = {
  id: string;
  companyId: string;
  projectId: string | null;
  projectWorkspaceId: string | null;
  sourceIssueId: string | null;
  originIssueVerified: boolean;
  status: string;
  repoUrl: string | null;
  baseRef: string | null;
};

export type GitHubAppInventorySource = {
  executionWorkspaceId: string;
  repoUrl: string;
  repositoryIdentity: string;
  relativePath: string;
  requestedRef: string;
  pinnedCommit: string | null;
  state: string;
};

export type GitHubAppSourceSnapshot = {
  issue: GitHubAppIssueSource | null;
  workspaces: GitHubAppWorkspaceSource[];
  executionWorkspace?: GitHubAppExecutionSource | null;
  inventory?: GitHubAppInventorySource[];
  referencedProjectIds?: string[];
};

export type GitHubAppWorkspaceSource = {
  id: string;
  projectId: string;
  sourceType: string;
  cwd: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  remoteProvider: string | null;
  remoteWorkspaceRef: string | null;
  setupCommand: string | null;
  cleanupCommand: string | null;
  metadata: Record<string, unknown> | null;
};

const repoOnlyCwdSentinel = "/__paperclip_repo_only__";
function metadataRepositoryUrl(row: GitHubAppWorkspaceSource): unknown {
  return row.metadata?.githubRepositoryUrl;
}
function isConfiguredWorkspaceSource(row: GitHubAppWorkspaceSource): boolean {
  return row.sourceType !== "local_path" ||
    Boolean(row.repoUrl || row.cwd || row.remoteProvider || row.remoteWorkspaceRef ||
      row.setupCommand || row.cleanupCommand || metadataRepositoryUrl(row));
}
function isSupportedAppSource(row: GitHubAppWorkspaceSource): boolean {
  const metadataUrl = metadataRepositoryUrl(row);
  if (metadataUrl !== undefined && metadataUrl !== null && metadataUrl !== "") {
    if (typeof metadataUrl !== "string") return false;
    try {
      if (repositoryForGitHubAppRun({ paperclipWorkspace: { repoUrl: metadataUrl } }) !==
          repositoryForGitHubAppRun({ paperclipWorkspace: { repoUrl: row.repoUrl } })) return false;
    } catch { return false; }
  }
  return row.sourceType === "git_repo" &&
    (!row.cwd || row.cwd === repoOnlyCwdSentinel) &&
    !row.remoteProvider && !row.remoteWorkspaceRef &&
    !row.setupCommand && !row.cleanupCommand;
}

/** Match the DB's complete configured source set, before any Git operation. */
export function selectConfiguredRunSource(
  snapshot: GitHubAppSourceSnapshot,
  manifest: unknown,
  principal: { companyId: string; agentId: string },
): GitHubAppRunSource {
  const { issue, workspaces, executionWorkspace, inventory = [], referencedProjectIds = [] } = snapshot;
  if (!issue?.projectId || referencedProjectIds.length > 0) {
    throw new Error("GitHub App run requires exactly one configured project repository");
  }
  const selection = issue.workspaceSelection?.selection;
  if (selection && !["configured_source", "existing"].includes(selection.kind)) {
    throw new Error("GitHub App run workspace selection is not a configured source");
  }
  const boundId = issue.executionWorkspaceId ?? null;
  if (Boolean(boundId) !== Boolean(executionWorkspace) ||
      (selection?.kind === "existing" && selection.workspaceId !== boundId) ||
      (executionWorkspace && (executionWorkspace.id !== boundId ||
        executionWorkspace.projectId !== issue.projectId || executionWorkspace.status !== "active" ||
        !executionWorkspace.sourceIssueId || !executionWorkspace.originIssueVerified ||
        !executionWorkspace.projectWorkspaceId))) {
    throw new Error("GitHub App run execution workspace binding is missing or changed");
  }
  const selectedId = executionWorkspace?.projectWorkspaceId
    ?? (selection?.kind === "configured_source" ? selection.projectWorkspaceId : null)
    ?? issue.projectWorkspaceId;
  if (!selectedId || (!executionWorkspace && selection?.kind === "configured_source" && selection.projectWorkspaceId !== selectedId) ||
      (!executionWorkspace && issue.projectWorkspaceId && issue.projectWorkspaceId !== selectedId)) {
    throw new Error("GitHub App run source is missing or changed");
  }
  const source = workspaces.find((row) => row.id === selectedId);
  if (!source || source.projectId !== issue.projectId || !source.repoUrl || !isSupportedAppSource(source) ||
      (executionWorkspace && (executionWorkspace.repoUrl !== source.repoUrl ||
        executionWorkspace.baseRef !== source.repoRef))) {
    throw new Error("GitHub App run source is missing or changed");
  }
  // Every configured checkout is visible to the preparation path. An inventory
  // entry may be prepared later, so even a pending entry is a second source.
  const configured = workspaces.filter(isConfiguredWorkspaceSource);
  if (configured.length !== 1 || configured[0]!.id !== selectedId || inventory.length > 0) {
    throw new Error("GitHub App run requires exactly one repository");
  }
  const route = selectGitHubAppRunRoute(manifest, {
    paperclipWorkspace: { repoUrl: source.repoUrl }, paperclipWorkspaces: [],
  }, principal);
  return Object.freeze({ projectId: source.projectId, workspaceId: source.id,
    executionWorkspaceId: boundId,
    sourceIssueId: executionWorkspace?.sourceIssueId ?? null,
    bindingRevision: issue.workspaceBindingRevision ?? 0,
    requestedWorkspaceId: issue.projectWorkspaceId,
    selectionFingerprint: JSON.stringify(issue.workspaceSelection),
    inventory: Object.freeze([]),
    repoUrl: source.repoUrl, repoRef: source.repoRef,
    route: Object.freeze({ ...route, permissions: Object.freeze({ ...route.permissions }) }) });
}

export function assertConfiguredRunSourceUnchanged(
  selected: GitHubAppRunSource,
  snapshot: GitHubAppSourceSnapshot,
): void {
  const { issue, workspaces, executionWorkspace, inventory = [], referencedProjectIds = [] } = snapshot;
  const source = workspaces.find((row) => row.id === selected.workspaceId);
  if (!issue || !source || issue.projectId !== selected.projectId ||
      (issue.executionWorkspaceId ?? null) !== selected.executionWorkspaceId ||
      (issue.workspaceBindingRevision ?? 0) !== selected.bindingRevision ||
      issue.projectWorkspaceId !== selected.requestedWorkspaceId ||
      JSON.stringify(issue.workspaceSelection) !== selected.selectionFingerprint ||
      (!selected.executionWorkspaceId && issue.workspaceSelection?.selection?.kind === "configured_source" &&
        issue.workspaceSelection.selection.projectWorkspaceId !== selected.workspaceId) ||
      (issue.workspaceSelection?.selection?.kind === "existing" &&
        issue.workspaceSelection.selection.workspaceId !== selected.executionWorkspaceId) ||
      (issue.workspaceSelection?.selection && !["configured_source", "existing"].includes(issue.workspaceSelection.selection.kind)) ||
      source.projectId !== selected.projectId || !isSupportedAppSource(source) || source.repoUrl !== selected.repoUrl ||
      source.repoRef !== selected.repoRef ||
      workspaces.filter(isConfiguredWorkspaceSource).length !== 1 ||
      inventory.length !== 0 || referencedProjectIds.length !== 0 ||
      Boolean(executionWorkspace) !== Boolean(selected.executionWorkspaceId) ||
      (executionWorkspace && (executionWorkspace.id !== selected.executionWorkspaceId ||
        executionWorkspace.status !== "active" ||
        executionWorkspace.projectId !== selected.projectId ||
        executionWorkspace.sourceIssueId !== selected.sourceIssueId ||
        !executionWorkspace.sourceIssueId || !executionWorkspace.originIssueVerified ||
        executionWorkspace.projectWorkspaceId !== selected.workspaceId ||
        executionWorkspace.repoUrl !== selected.repoUrl ||
        executionWorkspace.baseRef !== selected.repoRef))) {
    throw new Error("GitHub App run source changed before materialization");
  }
}

const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const permissionName = /^[a-z][a-z_]*$/;
const supportedApps = new Set(["agenzia-dev", "agenzia-qa", "agenzia-merge", "agenzia-sicurezza"]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Use only the selected run's recorded workspace sources, never cwd or host Git. */
export function repositoryForGitHubAppRun(snapshot: unknown): string {
  const context = record(snapshot);
  const primary = record(context?.paperclipWorkspace);
  const extras = context?.paperclipWorkspaces;
  if (!primary || (extras !== undefined && !Array.isArray(extras))) {
    throw new Error("GitHub App run workspace context is missing");
  }
  if (Array.isArray(extras) && extras.length > 0) {
    throw new Error("GitHub App run requires exactly one repository source");
  }
  const sources = [primary.repoUrl];
  const repositories = new Set<string>();
  for (const source of sources) {
    if (source === null || source === undefined || source === "") continue;
    if (typeof source !== "string") throw new Error("GitHub App run repository source is invalid");
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(source);
    if (!match || !repositoryName.test(match[1]!) || match[1]!.split("/").some((part) => part === "." || part === "..")) {
      throw new Error("GitHub App run repository source is not an exact GitHub repository");
    }
    repositories.add(match[1]!);
  }
  if (repositories.size !== 1) throw new Error("GitHub App run requires exactly one repository");
  return [...repositories][0]!;
}

/** A route belongs to exactly one repository and one stable company/agent identity. */
export function selectGitHubAppRunRoute(
  manifest: unknown,
  snapshot: unknown,
  principal: { companyId: string; agentId: string },
): GitHubAppRunRoute {
  if (!principal.companyId || !principal.agentId) throw new Error("GitHub App run identity is missing");
  const root = record(manifest);
  if (!root || Object.keys(root).sort().join(",") !== "repositories,version" || root.version !== 1) {
    throw new Error("GitHub App routing manifest is invalid");
  }
  const entries = record(root.repositories);
  const repository = repositoryForGitHubAppRun(snapshot);
  const entry = record(entries?.[repository]);
  const apps = entry && Object.keys(entry).length === 1 ? record(entry.apps) : null;
  if (!apps) throw new Error("GitHub App run repository is not mapped");
  const candidates: GitHubAppRunRoute[] = [];
  for (const [app, raw] of Object.entries(apps)) {
    if (!supportedApps.has(app)) throw new Error("GitHub App route app is not supported");
    const route = record(raw);
    if (!route || Object.keys(route).sort().join(",") !== "agents,app_id,installation_id,permissions") {
      throw new Error("GitHub App route is invalid");
    }
    const agents = route.agents;
    const permissions = record(route.permissions);
    const subjects = Array.isArray(agents) ? agents.map(record) : [];
    if (!Array.isArray(agents) || agents.length === 0 ||
        !subjects.every((subject) => subject && Object.keys(subject).sort().join(",") === "agent_id,company_id" &&
          typeof subject.company_id === "string" && Boolean(subject.company_id.trim()) &&
          typeof subject.agent_id === "string" && Boolean(subject.agent_id.trim())) ||
        new Set(subjects.map((subject) => `${subject?.company_id}:${subject?.agent_id}`)).size !== subjects.length ||
        !Number.isSafeInteger(route.app_id) || Number(route.app_id) <= 0 ||
        !Number.isSafeInteger(route.installation_id) || Number(route.installation_id) <= 0 ||
        !permissions || Object.keys(permissions).length === 0 ||
        !Object.entries(permissions).every(([name, level]) => permissionName.test(name) &&
          (level === "read" || (level === "write" && name === "contents")))) {
      throw new Error("GitHub App route is invalid");
    }
    if (subjects.some((subject) => subject?.company_id === principal.companyId &&
        subject?.agent_id === principal.agentId)) candidates.push({
      companyId: principal.companyId, agentId: principal.agentId, repository, app, appId: Number(route.app_id),
      installationId: Number(route.installation_id), permissions: permissions as Record<string, "read" | "write"> });
  }
  if (candidates.length !== 1) throw new Error("GitHub App run agent has no unique route");
  return candidates[0]!;
}
