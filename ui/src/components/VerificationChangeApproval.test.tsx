// @vitest-environment jsdom

import { act } from "react";
import type { AnchorHTMLAttributes } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "@paperclipai/shared";
import { ApprovalCard } from "./ApprovalCard";

const decideMock = vi.hoisted(() => vi.fn());
const approveMock = vi.hoisted(() => vi.fn());
const rejectMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

vi.mock("../api/approvals", () => ({
  approvalsApi: {
    decideVerificationChange: decideMock,
    approve: approveMock,
    reject: rejectMock,
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const boardRequest = {
  id: "req-1",
  companyId: "company-1",
  type: "verification_change",
  status: "pending",
  requestedByAgentId: "agent-dev",
  requestedByUserId: null,
  payload: {
    issueId: "issue-1",
    issueIdentifier: "AGE-42",
    attuale: "- PROVA 1: test verdi\n- PROVA 2: PR aperta",
    proposta: "- PROVA 1: test verdi\n- PROVA 2: PR unita su develop",
    motivo: "La PR è già unita: la condizione giusta è il merge.",
    richiedente: { agentId: "agent-dev", userId: null, nome: "Sviluppo", vendor: ["anthropic"] },
    approvatoreIndicato: null,
  },
  decisionNote: null,
  decidedByUserId: null,
  decidedAt: null,
  createdAt: new Date("2026-12-04T09:00:00.000Z"),
  updatedAt: new Date("2026-12-04T09:00:00.000Z"),
} as unknown as Approval;

function setNativeValue(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ApprovalCard for a board-addressed verification change", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    decideMock.mockReset().mockResolvedValue({ id: "req-1", stato: "approved" });
    approveMock.mockReset();
    rejectMock.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(onDecided = vi.fn()) {
    act(() => {
      root.render(
        <ApprovalCard
          approval={boardRequest}
          requesterAgent={null}
          onApprove={approveMock}
          onReject={rejectMock}
          onDecided={onDecided}
        />,
      );
    });
    return onDecided;
  }

  it("shows task link, current check, proposal, readable diff and reason", () => {
    render();
    const link = container.querySelector('a[href="/issues/AGE-42"]');
    expect(link?.textContent).toContain("AGE-42");
    const text = container.textContent ?? "";
    expect(text).toContain("La PR è già unita: la condizione giusta è il merge.");
    expect(container.querySelector('[data-testid="verifica-attuale"]')?.textContent).toContain("PROVA 2: PR aperta");
    expect(container.querySelector('[data-testid="verifica-proposta"]')?.textContent).toContain("PROVA 2: PR unita su develop");
    const removed = [...container.querySelectorAll('[data-diff="tolta"]')].map((el) => el.textContent);
    const added = [...container.querySelectorAll('[data-diff="aggiunta"]')].map((el) => el.textContent);
    expect(removed.join("\n")).toContain("PROVA 2: PR aperta");
    expect(added.join("\n")).toContain("PROVA 2: PR unita su develop");
  });

  it("says it is the first write when the task has no canonical check yet (AGE-6934)", () => {
    act(() => {
      root.render(
        <ApprovalCard
          approval={{ ...boardRequest, payload: { ...(boardRequest.payload as object), attuale: null } } as unknown as Approval}
          requesterAgent={null}
          onApprove={approveMock}
          onReject={rejectMock}
          onDecided={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-testid="verifica-attuale"]')?.textContent).toContain("prima scrittura");
  });

  it("has no generic Approve/Reject buttons", () => {
    render();
    const labels = [...container.querySelectorAll("button")].map((button) => button.textContent?.trim());
    expect(labels).not.toContain("Approve");
    expect(labels).not.toContain("Reject");
  });

  it("sends the decision with motivation to the dedicated endpoint", async () => {
    const onDecided = render();
    const approveButton = container.querySelector('[data-testid="verifica-approva"]') as HTMLButtonElement;
    expect(approveButton.disabled).toBe(true);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const motivazione = "Il merge su develop è la prova corretta e verificabile per questo task.";
    act(() => setNativeValue(textarea, motivazione));
    expect(approveButton.disabled).toBe(false);
    await act(async () => {
      approveButton.click();
    });
    expect(decideMock).toHaveBeenCalledWith("issue-1", "req-1", { decisione: "approva", motivazione });
    expect(approveMock).not.toHaveBeenCalled();
    expect(rejectMock).not.toHaveBeenCalled();
    expect(onDecided).toHaveBeenCalled();
  });
});
