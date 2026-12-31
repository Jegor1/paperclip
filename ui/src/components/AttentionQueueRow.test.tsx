// @vitest-environment jsdom

import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { AnchorHTMLAttributes, ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import { ToastViewport } from "./ToastViewport";
import { ToastProvider } from "../context/ToastContext";
import { AttentionQueueRow } from "./AttentionQueueRow";

vi.mock("@/lib/router", () => ({
  useInRouterContext: () => false,
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

vi.mock("../api/access", () => ({ accessApi: { approveJoinRequest: vi.fn(), rejectJoinRequest: vi.fn() } }));
vi.mock("../api/approvals", () => ({
  approvalsApi: {
    approve: vi.fn(),
    reject: vi.fn(),
    requestRevision: vi.fn(),
  },
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    decideStalledReview: vi.fn(() => Promise.resolve({})),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act<T>(cb: () => T): T {
  let result: T | undefined;
  flushSync(() => {
    result = cb();
  });
  return result as T;
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function render(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root?.render(
      <ToastProvider>
        <QueryClientProvider client={client}>
          {element}
          <ToastViewport />
        </QueryClientProvider>
      </ToastProvider>,
    ),
  );
  return container;
}

function buildItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: "a1",
    companyId: "c1",
    sourceKind: "approval",
    subject: {
      kind: "approval",
      id: "approval-1",
      companyId: "c1",
      title: "Hire agent: Research Analyst",
      identifier: null,
      status: "pending",
      href: "/PAP/approvals/approval-1",
      metadata: {},
    },
    whyNow: "Approval is pending a board decision.",
    decisionVerbs: [],
    inlineResolvable: true,
    entryRule: "",
    exitRule: "",
    dedupKey: "approval:approval-1",
    dismissalKey: "attention:approval:approval-1",
    severity: "high",
    rank: 0,
    activityAt: "2026-07-09T12:00:00Z",
    createdAt: "2026-07-09T12:00:00Z",
    updatedAt: "2026-07-09T12:00:00Z",
    relatedIssue: null,
    project: null,
    workspace: null,
    detail: null,
    dismissal: null,
    ...overrides,
    audience: overrides.audience ?? { kind: "pool", userId: null, reason: "none" },
    stale: overrides.stale ?? null,
    changeFingerprint: overrides.changeFingerprint ?? "fixture.other",
    closeModes: overrides.closeModes ?? ["archive", "snooze"],
    obligationKey: overrides.obligationKey ?? null,
    obligationLeadId: overrides.obligationLeadId ?? null,
    required: overrides.required ?? false,
    expiresAt: overrides.expiresAt ?? null,
    ruleKey: overrides.ruleKey ?? null,
    originAgentName: overrides.originAgentName ?? null,
    queues: overrides.queues ?? [],
    shelf: overrides.shelf ?? false,
    retentionDays: overrides.retentionDays ?? 30,
    keep: overrides.keep ?? false,
    archivedAt: overrides.archivedAt ?? null,
    retentionVersion: overrides.retentionVersion ?? 1,
    decideBy: overrides.decideBy ?? null,
    decideByAttribution: overrides.decideByAttribution ?? null,
    snoozedUntil: overrides.snoozedUntil ?? null,
    trainingExampleId: overrides.trainingExampleId ?? null,
  };
}

const noop = () => {};

describe("AttentionQueueRow", () => {
  it("shows task, motivo and proposta on a board verification change, without generic verbs (AGE-6372)", () => {
    render(
      <AttentionQueueRow
        item={buildItem({
          subject: {
            kind: "approval",
            id: "vc-1",
            companyId: "c1",
            title: "Modifica della Verifica di PAP-42",
            identifier: null,
            status: "pending",
            href: "/PAP/approvals/vc-1",
            metadata: { type: "verification_change", issueId: "i42" },
          },
          whyNow: "Modifica della Verifica in attesa della decisione del board: si decide dal dettaglio, con motivazione.",
          decisionVerbs: [],
          inlineResolvable: false,
          relatedIssue: {
            kind: "issue",
            id: "i42",
            companyId: "c1",
            title: "Task con Verifica",
            identifier: "PAP-42",
            status: "in_progress",
            href: "/PAP/issues/PAP-42",
          },
          detail: {
            kind: "approval",
            approvalType: "verification_change",
            summaryExcerpt: "Motivo: la prova 2 non è misurabile — Proposta: - PROVA 2 misurata in CI",
            images: [],
          },
        })}
        companyId="c1"
        expanded={false}
        onToggleExpand={noop}
        onDismiss={noop}
      />,
    );

    const text = container?.textContent ?? "";
    expect(text).toContain("Modifica della Verifica di PAP-42");
    expect(text).toContain("Motivo: la prova 2 non è misurabile");
    expect(text).toContain("Proposta: - PROVA 2 misurata in CI");
    const link = Array.from(container?.querySelectorAll("a") ?? []).find((a) => a.textContent === "PAP-42");
    expect(link?.getAttribute("href")).toBe("/PAP/issues/PAP-42");
    const buttons = Array.from(container?.querySelectorAll("button") ?? []).map((b) => b.textContent ?? "");
    expect(buttons.some((label) => /approve|reject|request revision/i.test(label))).toBe(false);
  });
});
