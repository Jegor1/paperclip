// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { StatusIcon } from "./StatusIcon";

it.each(["in_review", "in_progress"])("animates only the current in-progress glyph when picking a status from %s", async (status) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StatusIcon status={status} onChange={vi.fn()} />));
    const trigger = host.querySelector("button")!;
    await act(async () => trigger.click());

    const option = document.querySelector('[role="dialog"] svg[aria-label="In Progress"]');
    expect(option).toBeTruthy();
    const isInProgress = status === "in_progress";
    expect(option!.classList.contains("motion-safe:animate-spin")).toBe(isInProgress);
    expect(trigger.querySelector("svg")!.classList.contains("motion-safe:animate-spin")).toBe(isInProgress);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  [1, "PAP-2280", "Blocked · explicit wait (person, approval, interaction or recovery) on PAP-2280, no active run"],
  [1, null, "Blocked · explicit wait (person, approval, interaction or recovery), no active run"],
  [2, "PAP-2280", "Blocked · 2 blockers on an explicit wait (person, approval, interaction or recovery), no active run"],
])("surfaces explicit-wait blocked copy (%i, %s) on the accessible label", (count, sample, label) => {
  const html = renderToStaticMarkup(
    <StatusIcon
      status="blocked"
      blockerAttention={{
        state: "stalled",
        reason: "explicit_wait",
        unresolvedBlockerCount: count,
        coveredBlockerCount: 0,
        stalledBlockerCount: 0,
        waitingBlockerCount: count,
        attentionBlockerCount: 0,
        sampleBlockerIdentifier: sample,
        sampleStalledBlockerIdentifier: null,
      }}
    />,
  );
  expect(html).toContain(label);
});
