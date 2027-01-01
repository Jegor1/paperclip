import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProxyApprovalStatus } from "@paperclipai/shared";
import { Link, useParams } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { api, ApiError } from "@/api/client";
import { authApi } from "@/api/auth";

export function AgentProxyApprovalPage() {
  const { id = "" } = useParams();
  const queryClient = useQueryClient();
  const path = `/agent-proxy-approvals/${encodeURIComponent(id)}`;
  const session = useQuery({ queryKey: ["auth", "session"], queryFn: () => authApi.getSession(), retry: false });
  const approval = useQuery({ queryKey: ["agent-proxy-approval", id], queryFn: () => api.get<AgentProxyApprovalStatus>(path), enabled: Boolean(id), retry: false });
  const approve = useMutation({
    mutationFn: () => api.post<AgentProxyApprovalStatus>(`${path}/approve`, {}),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ["agent-proxy-approval", id] }); },
  });

  if (session.isLoading || approval.isLoading) return <div role="status" className="mx-auto max-w-xl py-10 text-sm text-muted-foreground">Loading approval…</div>;
  if (session.error) return <div className="mx-auto max-w-xl py-10"><Card className="block p-6">
    <h1 className="text-xl font-semibold">Cannot check Board session</h1>
    <p className="mt-2 text-sm text-destructive">{session.error instanceof Error ? session.error.message : "Try opening this link again."}</p>
  </Card></div>;
  if (!session.data || (approval.error instanceof ApiError && approval.error.status === 401)) {
    return <div className="mx-auto max-w-xl py-10"><Card className="block p-6">
      <h1 className="text-xl font-semibold">Board sign in required</h1>
      <p className="mt-2 text-sm text-muted-foreground">Sign in with the Board account addressed by this request, then return to this link.</p>
      <Button asChild className="mt-4"><Link to={`/auth?next=${encodeURIComponent(path)}`}>Sign in</Link></Button>
    </Card></div>;
  }
  if (approval.error || !approval.data) return <div className="mx-auto max-w-xl py-10"><Card className="block p-6">
    <h1 className="text-xl font-semibold">Approval unavailable</h1>
    <p className="mt-2 text-sm text-destructive">{approval.error instanceof Error ? approval.error.message : "The link cannot be opened."}</p>
  </Card></div>;

  const request = approval.data;
  return <div className="mx-auto max-w-xl py-10"><Card className="block p-6">
    <h1 className="text-xl font-semibold">Approve agent proxy configuration</h1>
    <p className="mt-2 text-sm text-muted-foreground">Agent: {request.agentName}. This action sets HTTP_PROXY, HTTPS_PROXY, http_proxy and https_proxy in its adapter environment. Other configuration is preserved.</p>
    <p className="mt-2 text-sm text-muted-foreground">Company: {request.companyId}. Task: {request.issueId}. Agent ID: {request.agentId}. Action version: {request.actionVersion}.</p>
    {request.status === "approved" ? <p className="mt-4 text-sm">Approved. Reopening this link does not apply the change again.</p>
      : request.status === "revoked" ? <p className="mt-4 text-sm">This request was revoked.</p>
      : !request.configurationUnchanged ? <p className="mt-4 text-sm text-destructive">The agent configuration changed. Request a new approval.</p>
      : <Button className="mt-4" disabled={!request.canApprove || approve.isPending} onClick={() => approve.mutate()}>
        {approve.isPending ? "Approving…" : "Approve"}
      </Button>}
    {approve.error && <p className="mt-4 text-sm text-destructive">{approve.error instanceof Error ? approve.error.message : "Approval failed."}</p>}
  </Card></div>;
}
