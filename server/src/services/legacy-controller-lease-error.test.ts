import { describe, expect, it } from "vitest";
import {
  LegacyControllerLeaseLostError,
  controllerLeaseLostErrorCode,
} from "./legacy-controller-lease-error.js";

describe("controller lease loss classification (AGE-11875)", () => {
  it("classifies the typed error and the historical plain Error the same way", () => {
    expect(controllerLeaseLostErrorCode(new LegacyControllerLeaseLostError())).toBe("controller_lease_lost");
    expect(controllerLeaseLostErrorCode(new Error("Legacy controller lease lost"))).toBe("controller_lease_lost");
    expect(controllerLeaseLostErrorCode(new Error("wrapped: Legacy controller lease lost (run 1)"))).toBe("controller_lease_lost");
  });
  it("leaves unrelated errors alone", () => {
    expect(controllerLeaseLostErrorCode(new Error("boom"))).toBeNull();
    expect(controllerLeaseLostErrorCode("Legacy controller lease lost")).toBeNull();
    expect(controllerLeaseLostErrorCode(undefined)).toBeNull();
  });
});
