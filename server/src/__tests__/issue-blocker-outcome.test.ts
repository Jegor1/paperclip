import { describe, expect, it } from "vitest";
import {
  classifyIssueBlockerOutcome,
  describeCancelledBlockerOutcomeWake,
  extractCancellationReason,
  isClosedBlockerStatus,
} from "../services/issue-blocker-outcome.js";
import { describeIssueBlockerCancelledWake } from "../services/issue-blocker-cancelled-wakeups.js";

describe("issue blocker outcome (AGE-9022)", () => {
  it("closes the edge for done and cancelled only", () => {
    expect(isClosedBlockerStatus("done")).toBe(true);
    expect(isClosedBlockerStatus("cancelled")).toBe(true);
    for (const status of ["todo", "in_progress", "in_review", "blocked", "backlog", null]) {
      expect(isClosedBlockerStatus(status)).toBe(false);
    }
  });

  it("classifies only closed blockers: cancelled, mixed, done", () => {
    expect(classifyIssueBlockerOutcome({ blockerIssueIds: ["a"], cancelledBlockerIssueIds: ["a"] })).toBe("cancelled");
    expect(classifyIssueBlockerOutcome({ blockerIssueIds: ["a", "b"], cancelledBlockerIssueIds: ["a"] })).toBe("mixed");
    expect(
      classifyIssueBlockerOutcome({
        blockerIssueIds: ["a", "b"],
        cancelledBlockerIssueIds: ["a"],
        unresolvedBlockerIssueIds: ["b"],
      }),
    ).toBe("cancelled");
    expect(classifyIssueBlockerOutcome({ blockerIssueIds: ["a", "b"], cancelledBlockerIssueIds: [] })).toBe("done");
  });

  it("extracts the «Annullato perché:» reason", () => {
    expect(extractCancellationReason("Note.\nAnnullato perché:   il cliente ha ritirato la richiesta  ")).toBe(
      "il cliente ha ritirato la richiesta",
    );
    expect(extractCancellationReason("annullato perche: motivo")).toBe("motivo");
    expect(extractCancellationReason("Chiuso.")).toBeNull();
    expect(extractCancellationReason(null)).toBeNull();
  });

  it("describes a mixed dependency wake without calling the cancelled work done", () => {
    const block = describeCancelledBlockerOutcomeWake(
      {
        wakeReason: "issue_blockers_resolved",
        blockerOutcome: "mixed",
        cancelledBlockerSummaries: [{ id: "a", identifier: "AGE-1", cancellationReason: "superato" }],
      },
      "issue_blockers_resolved",
    );
    expect(block?.state).toBe("blocker_cancelled");
    expect(block?.instruction).toContain("Blocker outcome: MIXED");
    expect(block?.instruction).toContain("AGE-1 (a) was CANCELLED, its work was not completed (reason: «superato»)");
    expect(block?.instruction).toContain("do not treat its work as done");
  });

  it("returns no block when nothing was cancelled", () => {
    expect(describeCancelledBlockerOutcomeWake({ blockerOutcome: "done" }, "issue_blockers_resolved")).toBeNull();
  });

  it("describes the immediate cancelled wake even without enrichment", () => {
    const block = describeIssueBlockerCancelledWake({
      wakeReason: "issue_blocker_cancelled",
      cancelledBlockerIssueId: "a",
    });
    expect(block?.reason).toBe("issue_blocker_cancelled");
    expect(block?.instruction).toContain("Blocker outcome: CANCELLED");
    expect(block?.instruction).toContain("its work was not completed");
  });
});
