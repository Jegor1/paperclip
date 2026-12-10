import { describe, expect, it } from "vitest";
import { capSessionHandoffForCompactWake } from "./session-handoff-cap.js";

describe("session handoff cap at the source (AGE-5957 review 5)", () => {
  it("leaves a short or non-compact summary alone and cuts a long one once, pointing to pc.commenti", () => {
    const lungo = "RIASSUNTO-INIZIO " + "r".repeat(2000) + " RIASSUNTO-FINE";
    expect(capSessionHandoffForCompactWake(lungo, false)).toBe(lungo);
    expect(capSessionHandoffForCompactWake("breve", true)).toBe("breve");
    const tagliato = capSessionHandoffForCompactWake(lungo, true);
    expect(tagliato).toContain("RIASSUNTO-INIZIO");
    expect(tagliato).not.toContain("RIASSUNTO-FINE");
    expect(tagliato).toContain("pc.commenti");
    expect(tagliato.length).toBeLessThan(420);
  });
});
