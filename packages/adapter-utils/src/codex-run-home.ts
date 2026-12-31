import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "smol-toml";

export interface AcpxCodexRunHome {
  home: string;
  cleanup: () => Promise<void>;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Drop every `[mcp_servers.*]` table (also inside `[profiles.*]`) so that only
 * the MCP servers the run receives over ACP are visible to Codex. */
export function stripCodexMcpServers(config: Record<string, unknown>): Record<string, unknown> {
  const { mcp_servers: _top, ...rest } = config;
  if (isTable(rest.profiles)) {
    const profiles: Record<string, unknown> = {};
    for (const [name, profile] of Object.entries(rest.profiles)) {
      if (isTable(profile)) {
        const { mcp_servers: _p, ...others } = profile;
        profiles[name] = others;
      } else profiles[name] = profile;
    }
    rest.profiles = profiles;
  }
  return rest;
}

/**
 * A per-agent, per-run CODEX_HOME for the ACP engine. Credentials are linked
 * (never copied) to the managed home; config.toml keeps the non-MCP settings;
 * the directory is removed by `cleanup()` (call it in a finally).
 */
export async function prepareAcpxCodexRunHome(input: {
  /** Managed home owning auth.json, sessions and skills. */
  authHome: string;
  /** Home whose config.toml is the settings baseline (may equal authHome). */
  configHome?: string;
  parentDir: string;
  agentId: string;
  runId: string;
}): Promise<AcpxCodexRunHome> {
  const safe = /^[A-Za-z0-9_-]{1,128}$/;
  if (!safe.test(input.agentId) || !safe.test(input.runId)) throw new Error("Invalid Codex run home identity");
  const home = path.join(input.parentDir, input.agentId, input.runId);
  const cleanup = async () => { await rm(home, { recursive: true, force: true }); };
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await chmod(home, 0o700);
    await symlink(path.join(input.authHome, "auth.json"), path.join(home, "auth.json"), "file");
    for (const name of ["sessions", "archived_sessions", "skills"]) {
      const source = path.join(input.authHome, name);
      await mkdir(source, { recursive: true });
      await symlink(source, path.join(home, name), "dir");
    }
    const raw = await readFile(path.join(input.configHome ?? input.authHome, "config.toml"), "utf8").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    });
    await writeFile(path.join(home, "config.toml"), stringify(stripCodexMcpServers(parse(raw))), { flag: "wx", mode: 0o600 });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { home, cleanup };
}
