// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IssuePhaseRuns } from "./IssuePhaseRuns";

const mockRuns = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: mockRuns.rows }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

describe("task model by phase", () => {
  afterEach(() => { mockRuns.rows = []; });

  it("shows each recorded run and leaves absent phases empty", async () => {
    mockRuns.rows = [
      { runId: "run-1", taskPhase: "development", agentId: "agent-1", agentName: "Builder", provider: "openai", model: "gpt-override" },
      { runId: "run-2", taskPhase: "development", agentId: "agent-1", agentName: "Builder", provider: "openai", model: "gpt-compatible" },
      { runId: "run-3", taskPhase: "review", agentId: "agent-2", agentName: "Reviewer", provider: "anthropic", model: "claude-sonnet-5" },
    ];
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<IssuePhaseRuns issueId="issue-1" />));
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows.map((row) => row.querySelector("th")?.textContent)).toEqual(["Development", "Development", "Review", "QA", "Release"]);
    expect(rows[0]?.textContent).toContain("Builderopenaigpt-override");
    expect(rows[1]?.textContent).toContain("gpt-compatible");
    expect(rows[2]?.textContent).toContain("Revieweranthropicclaude-sonnet-5");
    expect(rows[3]?.querySelectorAll("td")).toHaveLength(3);
    expect([...rows[3]!.querySelectorAll("td")].every((cell) => cell.textContent === "")).toBe(true);
    expect([...rows[4]!.querySelectorAll("td")].every((cell) => cell.textContent === "")).toBe(true);
    await act(async () => root.unmount());
  });
});
