import { withoutServerEnvironmentMarker } from "@paperclipai/adapter-utils/remote-command-environment";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { get } from "node:http";
import path from "node:path";
import { runDeviceLogin } from "@paperclipai/adapter-codex-local/server";
import { runGrokBrowserLogin } from "@paperclipai/adapter-grok-local/server";
import { ensureCommandResolvable, resolveCommandForLogs } from "@paperclipai/adapter-utils/server-utils";
import { resolveCodexCommand, startAntigravityBrowserLogin } from "../vendor/paperclip-runner/index.js";
import { dedicatedAgentBaseEnvironment, dedicatedAgentLaunchEnabled, prepareAgentProcessLaunch } from "@paperclipai/adapter-utils/agent-process-launch";
import { logger } from "../middleware/logger.js";

export type LocalBrowserLoginState = {
  authorizationUrl?: string;
  code?: string;
  outcome?: "success" | "failure";
  error?: string;
  failureCode?: string;
  onFailure?: (errorCode: string) => void;
  submitCode?: (code: string) => void;
  submitCallback?: (url: string) => Promise<void>;
  submitRedirect?: (rawRedirectUrl: string) => Promise<void>;
  abort: () => void | Promise<void>;
};

// Node has no built-in PTY API. Python's standard-library pty module supplies
// the terminal required by both CLIs. The Docker image already includes
// python3. This bridge forwards only bytes; provider output is never logged.
const PYTHON_PTY_BRIDGE = String.raw`
import errno, os, pty, select, signal, sys
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
pid, master = pty.fork()
if pid == 0:
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
def stop(_signal, _frame):
    for kill in (os.killpg, os.kill):
        try: kill(pid, signal.SIGKILL)
        except ProcessLookupError: pass
    try: os.waitpid(pid, 0)
    except ChildProcessError: pass
    sys.exit(1)
signal.signal(signal.SIGTERM, stop)
signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
while True:
    readable, _, _ = select.select([master, 0], [], [])
    if 0 in readable:
        data = os.read(0, 4096)
        if data: os.write(master, data)
        else: stop(None, None)
    if master in readable:
        try: data = os.read(master, 4096)
        except OSError as error:
            if error.errno == errno.EIO: break
            raise
        if not data: break
        os.write(1, data)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

// Claude prints a fallback URL that redirects to a code page. Its browser
// launch receives a different URL whose redirect is the live loopback listener.
// Keep that URL in the private attempt home; never parse provider terminal text.
const PYTHON_BROWSER_HELPER = String.raw`#!/usr/bin/env python3
import os, sys
if len(sys.argv) != 2 or len(sys.argv[1]) > 8192:
    sys.exit(1)
file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "__BROWSER_URL_FILE__")
fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
try:
    os.write(fd, sys.argv[1].encode("utf-8"))
finally:
    os.close(fd)
`;

function expectedCallback(authorizationUrl: string) {
  const auth = new URL(authorizationUrl);
  if (auth.protocol !== "https:" || ![
    "https://claude.com/cai/oauth/authorize",
    "https://claude.ai/oauth/authorize",
  ].includes(auth.origin + auth.pathname) || auth.username || auth.password || auth.hash ||
      auth.searchParams.getAll("state").length !== 1 ||
      auth.searchParams.getAll("redirect_uri").length !== 1 ||
      auth.searchParams.get("code_challenge_method") !== "S256")
    throw new Error("Invalid browser authorization URL");
  const state = auth.searchParams.get("state");
  const redirect = new URL(auth.searchParams.get("redirect_uri")!);
  if (!state || state.length > 512 || redirect.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(redirect.hostname) ||
      !redirect.port || redirect.pathname !== "/callback" || redirect.search || redirect.hash ||
      redirect.username || redirect.password)
    throw new Error("Invalid browser authorization URL");
  return { port: redirect.port, state };
}

/** Validate every byte before constructing a loopback-only request. */
export function localCallbackTarget(input: string, authorizationUrl: string): URL {
  if (input.length > 8192 || !/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]{2,5}\/callback\?/u.test(input))
    throw new Error("Invalid callback URL");
  const { port, state } = expectedCallback(authorizationUrl);
  const callback = new URL(input);
  if (callback.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(callback.hostname) ||
      callback.port !== port || callback.pathname !== "/callback" || callback.hash ||
      callback.username || callback.password || callback.searchParams.getAll("code").length !== 1 ||
      callback.searchParams.getAll("state").length !== 1 ||
      [...callback.searchParams.keys()].some((key) => key !== "code" && key !== "state") ||
      callback.searchParams.get("state") !== state)
    throw new Error("Invalid callback URL");
  const code = callback.searchParams.get("code");
  if (!code || code.length > 4096) throw new Error("Invalid callback URL");
  const target = new URL(`http://127.0.0.1:${port}/callback`);
  target.searchParams.set("code", code);
  target.searchParams.set("state", state);
  return target;
}

async function deliverLocalCallback(target: URL) {
  await new Promise<void>((resolve, reject) => {
    const request = get(target, { timeout: 5000 }, (response) => {
      response.resume();
      if (response.statusCode && response.statusCode >= 200 && response.statusCode < 400) resolve();
      else reject(new Error("Callback delivery failed"));
    });
    request.on("timeout", () => request.destroy(new Error("Callback delivery timed out")));
    request.on("error", reject);
  });
}

/** Run a provider sign-in in the private home of one managed connection attempt. */
export function startLocalBrowserLogin(
  provider: "anthropic" | "openai" | "google" | "xai",
  home: string,
): LocalBrowserLoginState {
  if (provider === "google") {
    let googleState: LocalBrowserLoginState | undefined;
    googleState = startAntigravityBrowserLogin(home, {
      onFailure: (reason) => {
        if (reason !== "aborted") {
          const code = `antigravity_sign_in_${reason}`;
          logger.warn({ code: code.toUpperCase() }, "Google Antigravity sign-in failed");
          if (googleState) {
            googleState.failureCode = code;
            googleState.onFailure?.(code);
          }
        }
      },
    });
    return googleState;
  }
  if (process.platform === "win32") {
    return {
      outcome: "failure",
      failureCode: "unsupported_platform",
      error: "Subscription browser sign-in is not supported on native Windows because it requires a Unix terminal. Run Paperclip in WSL, Docker, or on a Linux or macOS host, then start sign-in again.",
      abort: () => {},
    };
  }
  const controller = new AbortController();
  let exited: Promise<void> | undefined;
  const state: LocalBrowserLoginState = { abort: () => {
    controller.abort();
    const refused = new Promise<never>((_resolve, reject) => { child?.once("error", (error) => { if (child?.pid) reject(error); }); });
    child?.kill("SIGTERM");
    return exited && Promise.race([exited, refused]);
  } };
  const args = provider === "anthropic" ? ["auth", "login", "--claudeai"] : ["login", "--device-auth"];
  const browserHelper = path.join(home, "paperclip-browser");
  const browserUrlFileName = `browser-authorization-${randomUUID()}`;
  const browserUrlFile = path.join(home, browserUrlFileName);
  let child: ChildProcessWithoutNullStreams | null = null;
  const driver = {
    async start(_command: string, onData: (chunk: string) => void): Promise<{ exitCode: number | null }> {
      let executable = provider === "xai" ? "grok" : "claude";
      if (provider === "xai") {
        try {
          await ensureCommandResolvable("grok", home, process.env);
          executable = path.resolve(home, await resolveCommandForLogs("grok", home, process.env));
        } catch {
          state.error = "Grok browser sign-in requires the Grok CLI. Install Grok on this execution host and ensure grok is on Paperclip's PATH, then start sign-in again.";
          throw new Error("Browser login runtime unavailable");
        }
      }
      if (provider === "openai") {
        const legacyPlatform = !((process.platform === "linux" || process.platform === "darwin")
          && (process.arch === "x64" || process.arch === "arm64"));
        try {
          if (legacyPlatform) {
            await ensureCommandResolvable("codex", home, process.env);
            executable = path.resolve(home, await resolveCommandForLogs("codex", home, process.env));
          } else {
            executable = resolveCodexCommand();
          }
        } catch {
          state.error = legacyPlatform
            ? "Codex browser sign-in requires the Codex CLI on this platform. Install Codex on this execution host and ensure codex is on Paperclip's PATH, then start sign-in again."
            : "Codex browser sign-in requires an installed Codex CLI. Install Codex on this execution host or restore Paperclip's runtime dependencies, then start sign-in again.";
          throw new Error("Browser login runtime unavailable");
        }
      }
      if (controller.signal.aborted) throw new Error("Local sign-in cancelled before launch");
      const env = { ...withoutServerEnvironmentMarker(dedicatedAgentLaunchEnabled() ? dedicatedAgentBaseEnvironment(process.env) : process.env),
        ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
        OPENAI_API_KEY: "", CODEX_API_KEY: "", XAI_API_KEY: "",
        CLAUDE_CONFIG_DIR: provider === "anthropic" ? home : process.env.CLAUDE_CONFIG_DIR,
        CODEX_HOME: provider === "openai" ? home : process.env.CODEX_HOME,
        GROK_HOME: provider === "xai" ? home : process.env.GROK_HOME,
        BROWSER: provider === "anthropic" ? browserHelper : "true",
      };
      return new Promise((resolve, reject) => {
        const launch = prepareAgentProcessLaunch("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, executable, ...args], env);
        child = spawn(launch.command, launch.args, { env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
        const running = child;
        exited = new Promise<void>((settled) => { running.once("close", () => settled()); });
        child.stdout.on("data", (bytes: Buffer) => onData(bytes.toString("utf8")));
        // Provider output may contain secrets. Never log or retain stderr.
        child.stderr.resume();
        child.once("error", () => {
          state.error = "Browser sign-in requires Python 3 and a working local terminal. Install Python 3 on this execution host, then start sign-in again.";
          reject(new Error("Browser login terminal unavailable"));
        });
        child.once("close", (exitCode) => resolve({ exitCode }));
      });
    },
    write(input: string) { child?.stdin.write(input); },
    stop() { child?.kill("SIGTERM"); },
    async dispose() { child?.kill("SIGTERM"); },
    async readFile(file: string) { const { readLocalAiCredentialFile } = await import("./local-ai-credential-file.js"); return Buffer.from(await readLocalAiCredentialFile(file)); },
  };
  if (provider === "anthropic") {
    const reportFailure = (code: string) => {
      if (controller.signal.aborted) return;
      state.failureCode = code;
      state.onFailure?.(code);
    };
    state.submitCallback = async (input) => {
      if (!state.authorizationUrl || state.outcome) throw new Error("Sign-in is no longer waiting for a callback");
      await deliverLocalCallback(localCallbackTarget(input, state.authorizationUrl));
    };
    void (async () => {
      try {
        await writeFile(browserHelper, PYTHON_BROWSER_HELPER.replace("__BROWSER_URL_FILE__", browserUrlFileName), { mode: 0o700 });
        let finished = false;
        const processResult = driver.start("", () => {}).then(
          (result) => { finished = true; return result; },
          () => { finished = true; return { exitCode: null }; },
        );
        const deadline = Date.now() + 10_000;
        while (!finished && !controller.signal.aborted && Date.now() < deadline) {
          let size = 0;
          try { size = (await stat(browserUrlFile)).size; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          if (size > 0) {
            if (size > 8192) break;
            const url = await readFile(browserUrlFile, "utf8");
            expectedCallback(url);
            state.authorizationUrl = url;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!state.authorizationUrl) {
          state.error = "Claude did not provide a localhost sign-in link. Start sign-in again.";
          driver.stop();
        }
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; driver.stop(); }, 15 * 60_000);
        try {
          const result = await processResult;
          state.outcome = state.authorizationUrl && result.exitCode === 0 ? "success" : "failure";
          if (state.outcome === "failure") reportFailure(timedOut ? "timeout" : "local_login_failed");
        } finally { clearTimeout(timeout); }
      } catch {
        state.error = "Claude browser sign-in could not start. Start sign-in again.";
        driver.stop();
        state.outcome = "failure";
        reportFailure("local_login_failed");
      }
    })();
  } else if (provider === "xai") {
    void runGrokBrowserLogin(driver, {
      timeoutMs: 15 * 60_000, signal: controller.signal,
      onPrompt: (prompt) => { state.authorizationUrl = prompt.url; state.code = prompt.code; },
    }).then((result) => {
      state.outcome = result.outcome === "success" ? "success" : "failure";
      if (result.outcome !== "success" && result.outcome !== "cancelled" && !controller.signal.aborted) {
        const code = result.outcome === "timeout" ? "timeout" : "local_login_failed";
        state.failureCode = code;
        state.onFailure?.(code);
      }
    })
      .catch(() => {
        state.outcome = "failure";
        if (!controller.signal.aborted) {
          state.failureCode = "local_login_failed";
          state.onFailure?.("local_login_failed");
        }
      });
  } else {
    void runDeviceLogin(driver, {
      timeoutMs: 15 * 60_000, signal: controller.signal,
      onPrompt: (prompt) => { state.authorizationUrl = prompt.url; state.code = prompt.code; },
    }).then((result) => {
      state.outcome = result.outcome === "success" ? "success" : "failure";
      if (result.outcome !== "success" && result.outcome !== "cancelled" && !controller.signal.aborted) {
        const code = result.outcome === "timeout" ? "timeout" : "device_login_failed";
        state.failureCode = code;
        state.onFailure?.(code);
      }
    })
      .catch(() => {
        state.outcome = "failure";
        if (!controller.signal.aborted) {
          state.failureCode = "device_login_failed";
          state.onFailure?.("device_login_failed");
        }
      });
  }
  return state;
}
