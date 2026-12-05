import { readFile } from "node:fs/promises";
import { AntigravityRuntimeChallengeSchema, AntigravityVerificationUrlSchema, type AntigravityAuthChallenge } from "@cloud-worker/shared";
import type { SandboxManager } from "./sandbox";

export const AGY_DIR = "/home/user/.cloud-worker/antigravity";
export const AGY_RUNNER = `${AGY_DIR}/runner.mjs`;
const AGY_PROFILE = `${AGY_DIR}/profile`;
const AGY_BINARY = `${AGY_DIR}/antigravity`;
const LOGIN_FILE = `${AGY_DIR}/login.json`;
const VERIFICATION_FILE = `${AGY_DIR}/verification.json`;
export const ANTIGRAVITY_VERIFICATION_EXIT_CODE = 3;
const LOGIN_TIMEOUT_MS = 300_000;
const RELEASE_URL = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz";
const RELEASE_SHA512 = "b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a";

export async function prepareAntigravity(sandbox: SandboxManager): Promise<void> {
  await sandbox.makeDir(AGY_DIR);
  const install = await sandbox.exec(`
set -eu
test "$(uname -m)" = x86_64
unshare --user --map-root-user true
umask 077
mkdir -p '${AGY_PROFILE}/antigravity-acp'
chmod 700 '${AGY_DIR}' '${AGY_PROFILE}'
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl -fsSL --connect-timeout 15 --max-time 110 --retry 2 --proto '=https' -o "$archive" '${RELEASE_URL}'
printf '%s  %s\\n' '${RELEASE_SHA512}' "$archive" | sha512sum --check --status
tar -xzf "$archive" -C '${AGY_DIR}'
test -x '${AGY_BINARY}'
'${AGY_BINARY}' acp --help >/dev/null
`, { cwd: "/home/user", timeoutMs: 150_000 });
  if (install.exitCode !== 0) throw new Error("Could not install the verified Antigravity runtime in the sandbox.");

  await sandbox.writeFile(`${AGY_PROFILE}/antigravity-acp/settings.json`, JSON.stringify({
    auth: { type: "oauth-personal" },
    agentMode: "",
    enableTerminalSandbox: true,
    toolPermission: "proceed-in-sandbox",
    permissions: {
      deny: ["unsandboxed(*)", `read_file(${AGY_DIR}/**)`, `write_file(${AGY_DIR}/**)`],
    },
  }));
  await sandbox.writeFile(AGY_RUNNER, await readFile(new URL("./agent/antigravity-runner.mjs", import.meta.url), "utf8"));
  await sandbox.writeFile(`${AGY_DIR}/acp-runner.mjs`, await readFile(new URL("./agent/acp-runner.mjs", import.meta.url), "utf8"));
}

async function readLoginFile(sandbox: SandboxManager) {
  try {
    const contents = await sandbox.readFile(LOGIN_FILE);
    const parsed = AntigravityRuntimeChallengeSchema.safeParse(JSON.parse(contents));
    if (parsed.success && parsed.data.expiresAt > Date.now()) return parsed.data;
  } catch {
    // The login process may be starting, verifying a code, or cleaning up.
  }
  return null;
}

export async function readAntigravityChallenge(sandbox: SandboxManager): Promise<AntigravityAuthChallenge | null> {
  const login = await readLoginFile(sandbox);
  return login && { authorizationUrl: login.authorizationUrl, expiresAt: login.expiresAt };
}

export async function readAntigravityVerificationUrl(sandbox: SandboxManager): Promise<string | null> {
  try {
    const contents = await sandbox.readFile(VERIFICATION_FILE);
    if (contents.length > 16_384) return null;
    const url = AntigravityVerificationUrlSchema.safeParse(JSON.parse(contents));
    return url.success ? url.data : null;
  } catch {
    return null;
  }
}

export async function submitAntigravityCode(sandbox: SandboxManager, code: string): Promise<boolean> {
  const login = await readLoginFile(sandbox);
  if (!login) return false;
  try {
    await sandbox.sandbox.commands.sendStdin(login.pid, `${code}\n`);
    return true;
  } catch {
    return false;
  }
}

export async function signInToAntigravity(sandbox: SandboxManager): Promise<void> {
  const expiresAt = Date.now() + LOGIN_TIMEOUT_MS;
  let onLink: (url: string) => void = () => {};
  const link = new Promise<string>((resolve) => { onLink = resolve; });
  let output = "";
  const login = await sandbox.sandbox.commands.run(`exec node '${AGY_RUNNER}' login`, {
    background: true,
    stdin: true,
    cwd: "/home/user",
    timeoutMs: LOGIN_TIMEOUT_MS,
    onStdout: (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (output.length > 8192) onLink("");
      else if (newline !== -1) onLink(output.slice(0, newline).trim());
    },
  });
  try {
    const completion = login.wait();
    const authorizationUrl = await Promise.race([link, completion.then(() => "")]);
    const challenge = AntigravityRuntimeChallengeSchema.parse({ authorizationUrl, expiresAt, pid: login.pid });
    await sandbox.writeFile(LOGIN_FILE, JSON.stringify(challenge));
    await completion;
  } catch {
    throw new Error("Antigravity sign-in failed or expired. Start a new task to try again.");
  } finally {
    await login.kill().catch(() => {});
    await sandbox.sandbox.files.remove(LOGIN_FILE).catch(() => {});
  }
}
