// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentProxyApprovalPage } from "./AgentProxyApproval";

const getSession = vi.hoisted(() => vi.fn());
const getApproval = vi.hoisted(() => vi.fn());
const postApproval = vi.hoisted(() => vi.fn());
vi.mock("@/api/auth", () => ({ authApi: { getSession: () => getSession() } }));
vi.mock("@/api/client", async importOriginal => ({ ...(await importOriginal<typeof import("@/api/client")>()), api: {
  get: (path: string) => getApproval(path), post: (path: string, body: unknown) => postApproval(path, body),
} }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: null }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const approval = { id: "00000000-0000-4000-8000-000000000001", agentName: "Archivio 3", actionVersion: 1,
  companyId: "00000000-0000-4000-8000-000000000002", issueId: "00000000-0000-4000-8000-000000000003",
  agentId: "00000000-0000-4000-8000-000000000004",
  status: "pending", configurationUnchanged: true, canApprove: true };

describe("AgentProxyApprovalPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(() => {
    container = document.createElement("div"); document.body.appendChild(container);
    getSession.mockResolvedValue({ user: { id: "board-user" } });
    getApproval.mockResolvedValue(approval);
    postApproval.mockImplementation(async () => {
      const resolved = { ...approval, status: "approved", canApprove: false };
      getApproval.mockResolvedValue(resolved);
      return resolved;
    });
  });
  afterEach(async () => { if (root) await act(async () => root!.unmount()); container.remove(); vi.clearAllMocks(); });

  async function mount() {
    root = createRoot(container);
    await act(async () => root!.render(<MemoryRouter initialEntries={[`/agent-proxy-approvals/${approval.id}`]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Routes><Route path="/agent-proxy-approvals/:id" element={<AgentProxyApprovalPage />} /></Routes>
      </QueryClientProvider>
    </MemoryRouter>));
    await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
  }

  it("shows one approval action on a durable pending link and writes only after the click", async () => {
    await mount();
    const button = Array.from(container.querySelectorAll("button")).find(node => node.textContent === "Approve");
    expect(button).toBeTruthy();
    expect(container.textContent).toContain(approval.companyId);
    expect(container.textContent).toContain(approval.issueId);
    expect(container.textContent).toContain(approval.agentId);
    expect(postApproval).not.toHaveBeenCalled();
    await act(async () => button!.click());
    expect(postApproval).toHaveBeenCalledWith(`/agent-proxy-approvals/${approval.id}/approve`, {});
    await act(async () => { await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("Reopening this link does not apply the change again");
  });

  it("requires sign in and withholds the action on a stale target", async () => {
    getSession.mockResolvedValueOnce(null);
    await mount();
    expect(container.textContent).toContain("Board sign in required");
    expect(container.textContent).not.toContain("Approve agent proxy configuration");
    await act(async () => root!.unmount());
    root = undefined;
    getApproval.mockResolvedValueOnce({ ...approval, configurationUnchanged: false, canApprove: false });
    await mount();
    expect(container.textContent).toContain("The agent configuration changed");
    expect(Array.from(container.querySelectorAll("button")).some(node => node.textContent === "Approve")).toBe(false);
  });
});
