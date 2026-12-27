import { describe, expect, it } from "vitest";
import { lstat, mkdtemp, mkdir, readFile, readlink, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareAcpxCodexRunHome } from "./codex-run-home.js";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-run-home-"));
  const auth = path.join(root, "managed");
  await mkdir(auth);
  await writeFile(path.join(auth, "auth.json"), '{"token":"x"}');
  await writeFile(path.join(auth, "config.toml"), [
    'model = "gpt-x"', "", "[mcp_servers.shared]", 'command = "secret-mcp"', "",
    "[profiles.p]", 'model = "m"', "", "[profiles.p.mcp_servers.q]", 'command = "q"', "",
  ].join("\n"));
  await writeFile(path.join(auth, "shared-profile.md"), "shared");
  return { root, auth, parent: path.join(root, "runs") };
}

describe("prepareAcpxCodexRunHome", () => {
  it("gives distinct homes per run, links auth, strips mcp_servers, ignores shared files", async () => {
    const f = await fixture();
    try {
      const a = await prepareAcpxCodexRunHome({ authHome: f.auth, parentDir: f.parent, agentId: "ag", runId: "r1" });
      const b = await prepareAcpxCodexRunHome({ authHome: f.auth, parentDir: f.parent, agentId: "ag", runId: "r2" });
      expect(a.home).not.toBe(b.home);
      expect((await lstat(path.join(a.home, "auth.json"))).isSymbolicLink()).toBe(true);
      expect(await readlink(path.join(a.home, "auth.json"))).toBe(path.join(f.auth, "auth.json"));
      const config = await readFile(path.join(a.home, "config.toml"), "utf8");
      expect(config).toContain("gpt-x");
      expect(config).not.toContain("mcp_servers");
      expect(config).not.toContain("secret-mcp");
      expect(await readdir(a.home)).not.toContain("shared-profile.md");
      await a.cleanup(); await b.cleanup();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("removes the directory on cleanup, also after an error", async () => {
    const f = await fixture();
    try {
      const run = await prepareAcpxCodexRunHome({ authHome: f.auth, parentDir: f.parent, agentId: "ag", runId: "r3" });
      try { throw new Error("boom"); } catch { /* run failed */ } finally { await run.cleanup(); }
      await expect(stat(run.home)).rejects.toThrow();
      await writeFile(path.join(f.auth, "config.toml"), "not = [valid");
      await expect(prepareAcpxCodexRunHome({ authHome: f.auth, parentDir: f.parent, agentId: "ag", runId: "r4" })).rejects.toThrow();
      await expect(stat(path.join(f.parent, "ag", "r4"))).rejects.toThrow();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});
