import { and, asc, eq, isNull } from "drizzle-orm";
import { executionWorkspaceRepositories, executionWorkspaces, issueComments, issues, projectWorkspaces, type Db } from "@paperclipai/db";
import { extractProjectMentionIds } from "@paperclipai/shared";
import {
  assertConfiguredRunSourceUnchanged,
  selectConfiguredRunSource,
  type GitHubAppRunSource, type GitHubAppSourceSnapshot,
} from "../github-app-run-routing.js";

export type { GitHubAppRunSource } from "../github-app-run-routing.js";

/** Company-scoped DB read; call before configuration secrets and workspace work. */
async function readRunSourceSnapshot(
  db: Db,
  input: { companyId: string; issueId: string | null },
): Promise<GitHubAppSourceSnapshot> {
  const issueId = input.issueId;
  if (!issueId) throw new Error("GitHub App run has no task");
  return db.transaction(async reader => {
    const [issue] = await reader.select({
      projectId: issues.projectId,
      projectWorkspaceId: issues.projectWorkspaceId,
      executionWorkspaceId: issues.executionWorkspaceId,
      workspaceBindingRevision: issues.workspaceBindingRevision,
      workspaceSelection: issues.workspaceSelection,
    }).from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueId)));
    if (!issue?.projectId) throw new Error("GitHub App run has no configured project");
    const [executionWorkspace] = issue.executionWorkspaceId ? await reader.select({
      id: executionWorkspaces.id,
      companyId: executionWorkspaces.companyId,
      projectId: executionWorkspaces.projectId,
      projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
      sourceIssueId: executionWorkspaces.sourceIssueId,
      status: executionWorkspaces.status,
      repoUrl: executionWorkspaces.repoUrl,
      baseRef: executionWorkspaces.baseRef,
    }).from(executionWorkspaces).where(and(
      eq(executionWorkspaces.companyId, input.companyId),
      eq(executionWorkspaces.id, issue.executionWorkspaceId),
    )) : [];
    const [originIssue] = executionWorkspace?.sourceIssueId ? await reader.select({
      id: issues.id,
      projectId: issues.projectId,
      executionWorkspaceId: issues.executionWorkspaceId,
    }).from(issues).where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.id, executionWorkspace.sourceIssueId),
    )) : [];
    const inventory = executionWorkspace ? await reader.select({
      executionWorkspaceId: executionWorkspaceRepositories.executionWorkspaceId,
      repoUrl: executionWorkspaceRepositories.repoUrl,
      repositoryIdentity: executionWorkspaceRepositories.repositoryIdentity,
      relativePath: executionWorkspaceRepositories.relativePath,
      requestedRef: executionWorkspaceRepositories.requestedRef,
      pinnedCommit: executionWorkspaceRepositories.pinnedCommit,
      state: executionWorkspaceRepositories.state,
    }).from(executionWorkspaceRepositories).where(and(
      eq(executionWorkspaceRepositories.companyId, input.companyId),
      eq(executionWorkspaceRepositories.executionWorkspaceId, executionWorkspace.id),
    )) : [];
    const workspaces = await reader.select({
      id: projectWorkspaces.id,
      projectId: projectWorkspaces.projectId,
      sourceType: projectWorkspaces.sourceType,
      cwd: projectWorkspaces.cwd,
      repoUrl: projectWorkspaces.repoUrl,
      repoRef: projectWorkspaces.repoRef,
      remoteProvider: projectWorkspaces.remoteProvider,
      remoteWorkspaceRef: projectWorkspaces.remoteWorkspaceRef,
      setupCommand: projectWorkspaces.setupCommand,
      cleanupCommand: projectWorkspaces.cleanupCommand,
      metadata: projectWorkspaces.metadata,
    }).from(projectWorkspaces).where(and(
      eq(projectWorkspaces.companyId, input.companyId),
      eq(projectWorkspaces.projectId, issue.projectId),
    )).orderBy(asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id));
    const [issueText] = await reader.select({ title: issues.title, description: issues.description })
      .from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, issueId)));
    const comments = await reader.select({ body: issueComments.body }).from(issueComments).where(and(
      eq(issueComments.companyId, input.companyId),
      eq(issueComments.issueId, issueId),
      isNull(issueComments.deletedAt),
    ));
    const referencedProjectIds = [...new Set([issueText?.title ?? "", issueText?.description ?? "",
      ...comments.map(comment => comment.body)].flatMap(extractProjectMentionIds))]
      .filter(projectId => projectId !== issue.projectId);
    return { issue, executionWorkspace: executionWorkspace
      ? { ...executionWorkspace, originIssueVerified: Boolean(originIssue &&
        originIssue.projectId === executionWorkspace.projectId &&
        originIssue.executionWorkspaceId === executionWorkspace.id) } : null,
      inventory, workspaces, referencedProjectIds };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Freeze the DB binding and complete repository inventory for this run. */
export async function resolveRunSources(
  db: Db,
  input: { companyId: string; issueId: string | null; agentId: string; manifest: unknown },
): Promise<GitHubAppRunSource> {
  const snapshot = await readRunSourceSnapshot(db, input);
  return selectConfiguredRunSource(snapshot, input.manifest, {
    companyId: input.companyId, agentId: input.agentId,
  });
}

/** Re-read before each acquisition, so a concurrent binding edit cannot redirect a run. */
export async function assertRunSourcesUnchanged(
  db: Db,
  input: { companyId: string; issueId: string | null; selected: GitHubAppRunSource },
): Promise<void> {
  assertConfiguredRunSourceUnchanged(input.selected, await readRunSourceSnapshot(db, input));
}
