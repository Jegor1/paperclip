import { describe, expect, it, vi } from "vitest";
import { runChildProcess } from "./server-utils.js";

describe("runChildProcess stdin EPIPE", () => {
  it("does not raise an unhandled error when the child exits without reading stdin", async () => {
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const result = await runChildProcess(
        "epipe-test",
        process.execPath,
        ["-e", "process.exit(0)"],
        {
          cwd: process.cwd(),
          env: { PATH: process.env.PATH ?? "" },
          timeoutSec: 20,
          graceSec: 1,
          stdin: "x".repeat(4 * 1024 * 1024),
          onLog: async () => {},
        },
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(result.exitCode).toBe(0);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });
});
