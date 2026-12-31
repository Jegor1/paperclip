/** Local UID handoff for agent-owned children of a dedicated Paperclip server. */
const SUDO = "/usr/bin/sudo";
const EXEC = "/usr/local/libexec/paperclip-agent-exec";

export const AGENT_SUDO_COMMAND = `${SUDO} -n -u agenzia -- ${EXEC}`;

export function dedicatedAgentLaunchEnabled(
  settings: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = settings.PAPERCLIP_AGENT_SUDO_LAUNCHER;
  if (mode === undefined || mode === "") return false;
  if (mode !== "1" || process.platform !== "linux") {
    throw new Error("PAPERCLIP_AGENT_SUDO_LAUNCHER requires Linux and value 1");
  }
  return true;
}

export function dedicatedAgentBaseEnvironment(
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const keys = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR", "NODE_EXTRA_CA_CERTS"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (typeof inherited[key] === "string") env[key] = inherited[key];
  }
  env.HOME = "/home/agenzia";
  env.USER = "agenzia";
  env.LOGNAME = "agenzia";
  return env;
}

export function prepareAgentProcessLaunch(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  settings: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (!dedicatedAgentLaunchEnabled(settings)) return { command, args, env };
  if (!command || args.some((arg) => typeof arg !== "string")) {
    throw new Error("Invalid agent process command");
  }
  const launchEnv = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  delete launchEnv.PAPERCLIP_AGENT_EXEC_SPEC;
  delete launchEnv.PAPERCLIP_AGENT_SUDO_LAUNCHER;
  const spec = JSON.stringify({ argv: [command, ...args], env: launchEnv });
  if (Buffer.byteLength(spec, "utf8") > 120_000) {
    throw new Error("Agent process launch spec exceeds the local UID handoff limit");
  }
  return {
    command: SUDO,
    args: ["-n", "-u", "agenzia", "--", EXEC],
    // sudoers retains only the spec. The launcher passes exactly the requested
    // child environment to execve, without inheriting the server environment.
    env: { PATH: "/usr/bin:/bin", PAPERCLIP_AGENT_EXEC_SPEC: spec },
  };
}
