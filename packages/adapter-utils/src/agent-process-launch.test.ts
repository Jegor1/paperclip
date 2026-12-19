import { describe, expect, it } from "vitest";
import {
  dedicatedAgentBaseEnvironment,
  dedicatedAgentLaunchEnabled,
  prepareAgentProcessLaunch,
} from "./agent-process-launch.js";

describe("dedicated agent UID handoff", () => {
  it("keeps server credentials out of the inherited agent base environment", () => {
    const base = dedicatedAgentBaseEnvironment({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      DATABASE_URL: "server-only",
      PAPERCLIP_AGENT_PRIVATE_KEY: "server-only",
    });
    expect(base.PATH).toBe("/usr/bin:/bin");
    expect(base.HOME).toBe("/home/agenzia");
    expect(base.DATABASE_URL).toBeUndefined();
    expect(base.PAPERCLIP_AGENT_PRIVATE_KEY).toBeUndefined();
  });

  it.runIf(process.platform === "linux")("passes no command, arguments, or agent secrets on the sudo command line", () => {
    const launch = prepareAgentProcessLaunch(
      "/usr/bin/node",
      ["/agent/adapter.js", "--session", "opaque"],
      { PATH: "/agent/bin:/usr/bin", PAPERCLIP_API_KEY: "agent-secret" },
      { PAPERCLIP_AGENT_SUDO_LAUNCHER: "1" },
    );
    expect(launch.command).toBe("/usr/bin/sudo");
    expect(launch.args).toEqual([
      "-n", "-u", "agenzia", "--", "/usr/local/libexec/paperclip-agent-exec",
    ]);
    expect(launch.env).toEqual({
      PATH: "/usr/bin:/bin",
      PAPERCLIP_AGENT_EXEC_SPEC: expect.any(String),
    });
    expect(JSON.parse(launch.env.PAPERCLIP_AGENT_EXEC_SPEC!)).toEqual({
      argv: ["/usr/bin/node", "/agent/adapter.js", "--session", "opaque"],
      env: { PATH: "/agent/bin:/usr/bin", PAPERCLIP_API_KEY: "agent-secret" },
    });
  });

  it.runIf(process.platform === "linux")("rejects invalid activation and oversized handoffs", () => {
    expect(() => dedicatedAgentLaunchEnabled({ PAPERCLIP_AGENT_SUDO_LAUNCHER: "off" })).toThrow();
    expect(() => prepareAgentProcessLaunch("/bin/true", [], { BIG: "x".repeat(120_000) }, {
      PAPERCLIP_AGENT_SUDO_LAUNCHER: "1",
    })).toThrow(/exceeds/);
  });
});
