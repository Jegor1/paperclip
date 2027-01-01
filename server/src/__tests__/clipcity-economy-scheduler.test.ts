import { describe, expect, it } from "vitest";
import { dueEconomyJobs, nextRomeJob } from "../services/clipcity-economy-scheduler.js";

describe("FR-038/FR-042 scheduled city economy deadlines", () => {
  it("FR-042 calculates three daily food deadlines in Europe/Rome across daylight-saving time", () => {
    expect(nextRomeJob("breakfast", new Date("2027-01-01T06:29:00Z"))?.toISOString())
      .toBe("2027-01-01T06:30:00.000Z");
    expect(nextRomeJob("breakfast", new Date("2027-03-27T06:31:00Z"))?.toISOString())
      .toBe("2027-03-28T05:30:00.000Z");
    expect(nextRomeJob("lunch", new Date("2027-07-01T10:29:00Z"))?.toISOString())
      .toBe("2027-07-01T10:30:00.000Z");
    expect(nextRomeJob("dinner", new Date("2027-07-01T17:29:00Z"))?.toISOString())
      .toBe("2027-07-01T17:30:00.000Z");
  });

  it("FR-038/FR-042 schedules the monthly regulator before rent, bills and the M+2 bonus", () => {
    expect(nextRomeJob("regulator", new Date("2026-12-31T22:59:00Z"))?.toISOString())
      .toBe("2026-12-31T23:00:00.000Z");
    expect(nextRomeJob("rent", new Date("2026-12-31T23:00:00Z"))?.toISOString())
      .toBe("2026-12-31T23:10:00.000Z");
    expect(dueEconomyJobs(new Date("2026-12-31T23:16:00Z"))).toEqual(expect.arrayContaining([
      "regulator", "salary", "rent", "disk", "bonus",
    ]));
  });
});
