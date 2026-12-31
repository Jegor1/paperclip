// AGE-9822: test unitari dei punti 2-4 (errori motore in coda con backoff,
// disposizione esaurita → sveglia l'agente, setup_failed ritentato a 10 min).
// Il codice è in service.ts (commit 21f49097ae + correzione 3d83832c4c).
import { describe, expect, it } from "vitest";
import {
  classifyContinuationFailure,
  scheduledBackoffMs,
  resolveDispositionRepairRouting,
} from "./service.js";

const FIVE_MIN = 5 * 60_000;
const FIFTEEN_MIN = 15 * 60_000;
const ONE_HOUR = 60 * 60_000;
const TEN_MIN = 10 * 60_000;

describe("AGE-9822 punto 2 · errori motore: in coda con backoff 5/15/60 min poi ogni ora", () => {
  it.each([
    "adapter_failed",
    "timeout",
    "codex_transient_upstream",
    "codex_harness_crash",
    "claude_transient_upstream",
  ])("%s resta ritentabile con la schedule del motore", (errorCode) => {
    const classification = classifyContinuationFailure({ errorCode } as never);
    expect(classification.kind).toBe("transient_infra");
    expect(classification.backoffScheduleMs).toEqual([
      FIVE_MIN,
      FIFTEEN_MIN,
      ONE_HOUR,
      ONE_HOUR,
    ]);
    // finché il motore non risponde: 24 tentativi, non 10 (correzione AGE-9967)
    expect(classification.maxAttempts).toBe(24);
  });

  it("la schedule legge 5, 15, 60 min poi ogni ora, con indice limitato all'ultima voce", () => {
    const withSchedule = {
      backoffScheduleMs: [FIVE_MIN, FIFTEEN_MIN, ONE_HOUR, ONE_HOUR],
      baseBackoffMs: 0,
    };
    expect(scheduledBackoffMs(withSchedule, 1)).toBe(FIVE_MIN);
    expect(scheduledBackoffMs(withSchedule, 2)).toBe(FIFTEEN_MIN);
    expect(scheduledBackoffMs(withSchedule, 3)).toBe(ONE_HOUR);
    expect(scheduledBackoffMs(withSchedule, 4)).toBe(ONE_HOUR);
    expect(scheduledBackoffMs(withSchedule, 24)).toBe(ONE_HOUR);
  });

  it("senza schedule il backoff è esponenziale sulla base", () => {
    const withoutSchedule = { baseBackoffMs: 60_000 };
    expect(scheduledBackoffMs(withoutSchedule, 1)).toBe(60_000);
    expect(scheduledBackoffMs(withoutSchedule, 2)).toBe(120_000);
    expect(scheduledBackoffMs(withoutSchedule, 3)).toBe(240_000);
  });

  it("il motore spento per configurazione resta un blocco, non una coda", () => {
    //.adapter_engine_unavailable non si ripara chiedendo allo stesso motore:
    // va dal percorso configurazione (come prima di AGE-9822).
    expect(
      classifyContinuationFailure({
        errorCode: "adapter_engine_unavailable",
      } as never),
    ).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
  });
});

describe("AGE-9822 punto 3 · disposizione esaurita: sveglia l'agente, board solo dopo 3 escalation", () => {
  it("con agente assegnato sotto la soglia sveglia l'agente", () => {
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 1,
        hasAssignedAgent: true,
      }),
    ).toBe("agent_wake");
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 2,
        hasAssignedAgent: true,
      }),
    ).toBe("agent_wake");
  });

  it("la terza escalation consecutiva sullo stesso task va al board", () => {
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 3,
        hasAssignedAgent: true,
      }),
    ).toBe("board");
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 7,
        hasAssignedAgent: true,
      }),
    ).toBe("board");
  });

  it("senza agente assegnato va al board come prima", () => {
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 1,
        hasAssignedAgent: false,
      }),
    ).toBe("board");
  });

  it("la soglia è sovrascrivibile", () => {
    expect(
      resolveDispositionRepairRouting({
        consecutiveEscalationCount: 1,
        hasAssignedAgent: true,
        maxConsecutiveBeforeBoard: 1,
      }),
    ).toBe("board");
  });
});

describe("AGE-9822 punto 4 · setup_failed: un nuovo tentativo dopo 10 minuti", () => {
  it("setup_failed non è più non-ritentabile", () => {
    const classification = classifyContinuationFailure({
      errorCode: "setup_failed",
    } as never);
    expect(classification.kind).not.toBe("non_retryable");
    expect(classification.kind).toBe("transient_infra");
    expect(classification.maxAttempts).toBe(1);
    expect(classification.baseBackoffMs).toBe(TEN_MIN);
  });

  it("il primo (e unico) tentativo ritardato arriva a +10 minuti", () => {
    const classification = classifyContinuationFailure({
      errorCode: "setup_failed",
    } as never);
    expect(scheduledBackoffMs(classification, 1)).toBe(TEN_MIN);
  });
});