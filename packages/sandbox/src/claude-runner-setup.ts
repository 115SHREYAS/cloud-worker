import { readFile } from "node:fs/promises";
import type { SandboxManager } from "./sandbox";

/**
 * Installs and uploads the in-VM Claude Agent SDK runner so Claude tasks execute
 * via the official @anthropic-ai/claude-agent-sdk instead of raw `claude` CLI stdout.
 * Returns false when the install or a smoke import fails, letting AgentSession
 * fall back to the plain CLI path.
 */

export const CLAUDE_SDK_VERSION = "0.3.337";
export const CLAUDE_SANDBOX_TEMPLATE = "code-interpreter-v1";
export const CLAUDE_RUNNER_DIR = `/home/user/.cloud-worker/claude-runner-${CLAUDE_SDK_VERSION}`;
export const CLAUDE_RUNNER_SCRIPT = `${CLAUDE_RUNNER_DIR}/runner.mjs`;
export const CLAUDE_SESSION_FILE = "/home/user/.cloud-worker/claude-session-id";

let runnerSourceCache: string | undefined;

async function loadRunnerSource(): Promise<string> {
  if (!runnerSourceCache) {
    runnerSourceCache = await readFile(
      new URL("./agent/claude-runner.mjs", import.meta.url),
      "utf8",
    );
  }
  return runnerSourceCache;
}

export async function ensureClaudeSdkRunner(
  sandbox: Pick<SandboxManager, "exec" | "makeDir" | "writeFile">,
): Promise<boolean> {
  // Publish the runner only after the SDK passes the import check.
  const check = await sandbox.exec(
    `test -f "${CLAUDE_RUNNER_SCRIPT}" && test -d "${CLAUDE_RUNNER_DIR}/node_modules/@anthropic-ai/claude-agent-sdk"`,
  );
  if (check.exitCode === 0) {
    return true;
  }

  await sandbox.makeDir(CLAUDE_RUNNER_DIR);
  await sandbox.writeFile(
    `${CLAUDE_RUNNER_DIR}/package.json`,
    JSON.stringify(
      {
        name: "cw-claude-runner",
        private: true,
        type: "module",
        dependencies: {
          "@anthropic-ai/claude-agent-sdk": CLAUDE_SDK_VERSION,
        },
      },
      null,
      2,
    ),
  );
  for (const attempt of [1, 2]) {
    const install = await sandbox.exec(
      "npm install --omit=dev --no-audit --no-fund --loglevel=error",
      { cwd: CLAUDE_RUNNER_DIR, timeoutMs: 300_000 },
    );
    if (install.exitCode === 0) {
      const smoke = await sandbox.exec(
        `node -e "import('@anthropic-ai/claude-agent-sdk').then(({query, getSessionInfo}) => { if (typeof query !== 'function' || typeof getSessionInfo !== 'function') throw new Error('Missing SDK exports'); console.log('SDK_OK'); })"`,
        { cwd: CLAUDE_RUNNER_DIR, timeoutMs: 60_000 },
      );
      if (smoke.exitCode === 0 && smoke.stdout.includes("SDK_OK")) {
        await sandbox.writeFile(CLAUDE_RUNNER_SCRIPT, await loadRunnerSource());
        return true;
      }
      console.warn(`[claude-runner] Claude Agent SDK import failed: ${smoke.stderr.slice(0, 500)}`);
    } else {
      console.warn(`[claude-runner] Claude Agent SDK installation failed: ${install.stderr.slice(0, 500)}`);
    }
    if (attempt === 1) {
      // npm can report success on a retry while leaving an incomplete package in place.
      const cleanup = await sandbox.exec("rm -rf -- node_modules package-lock.json", {
        cwd: CLAUDE_RUNNER_DIR,
      });
      if (cleanup.exitCode !== 0) return false;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  return false;
}
