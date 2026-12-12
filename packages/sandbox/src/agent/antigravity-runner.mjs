import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { runAcp } from "./acp-runner.mjs";

const directory = fileURLToPath(new URL(".", import.meta.url));
const profile = join(directory, "profile");
const binary = join(directory, "antigravity");
const verificationPath = join(directory, "verification.json");
const args = ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"];
const env = {
  HOME: process.env.HOME,
  LANG: process.env.LANG,
  PATH: process.env.PATH,
  GEMINI_HOME: profile,
  // Use the CLI's remote sign-in flow in the headless Linux VM.
  SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
};

function parseVerificationError(log) {
  if (!log.includes("VALIDATION_REQUIRED")) return null;

  let verification = null;
  for (const match of log.matchAll(/"error"\s*:\s*(?=\{)/g)) {
    const body = log.slice(match.index + match[0].length);
    // The HTTP error body may be indented across multiple log lines.
    let depth = 0;
    for (const token of body.matchAll(/[{}]|"(?:\\.|[^"\\])*"/gs)) {
      if (token[0] === "{") depth++;
      if (token[0] === "}") depth--;
      if (depth !== 0) continue;
      let error;
      try {
        error = JSON.parse(body.slice(0, token.index + 1));
      } catch {
        break;
      }
      if (error?.code !== 403 || error.status !== "PERMISSION_DENIED" || !Array.isArray(error.details)) break;
      const detail = error.details.find((item) => item?.["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" && item.reason === "VALIDATION_REQUIRED");
      if (detail) verification = { url: typeof detail.metadata?.validation_url === "string" ? detail.metadata.validation_url : null };
      break;
    }
  }
  return verification;
}

function readVerificationError(pid) {
  // Antigravity can report end_turn even when Google rejects the model call.
  // Read only the tail of this ACP process's own log, and keep its contents in the VM.
  const logDir = join(profile, "antigravity-acp", "log");
  try {
    const name = readdirSync(logDir).find((file) => file.startsWith("acp-server-") && file.endsWith(`-${pid}.log`));
    if (!name) return null;
    const fd = openSync(join(logDir, name), "r");
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
      const count = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      return parseVerificationError(buffer.toString("utf8", 0, count));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

async function login() {
  const child = spawn(binary, [...args, "--login"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: child.stdout });
  let awaitingCode = false;
  let submitted = false;
  child.stdin.on("error", () => child.kill());
  output.on("line", (line) => {
    const value = line.trim();
    if (awaitingCode || submitted || !value.startsWith("https://accounts.google.com/")) return;
    awaitingCode = true;
    process.stdout.write(`${value}\n`);
  });
  input.on("line", (line) => {
    if (!awaitingCode || submitted || !/^[\w./~-]{1,2048}$/.test(line)) return;
    submitted = true;
    try {
      unlinkSync(join(directory, "login.json"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        child.kill();
        return;
      }
    }
    child.stdin.end(`${line}\n`);
  });
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    process.exitCode = code === 0 && submitted ? 0 : 1;
  } finally {
    input.close();
    process.stdin.pause();
    output.close();
  }
}

async function run(promptPath, continued) {
  rmSync(verificationPath, { force: true });
  await runAcp({
    name: "Antigravity",
    binary,
    args: [...args, "--sandbox"],
    env,
    sessionPath: join(directory, "session-id"),
    prompt: readFileSync(promptPath, "utf8"),
    continued,
    describeError: (error) => {
      const detail = String(error.message ?? "");
      if (error.code === -32000 || /authenticat|sign.in/i.test(detail)) {
        return "Antigravity authentication expired. Start a new task to sign in again.";
      }
      if (/quota|rate limit|resource.exhausted/i.test(detail)) {
        return "Antigravity quota or rate limit reached. Try again after it resets.";
      }
      return "Antigravity rejected the ACP request.";
    },
    configureSession: async (request, sessionId, session) => {
      // Antigravity can start in Default even when CLI settings differ.
      const mode = session?.configOptions?.find((option) => option.category === "mode" || option.id === "mode");
      if (mode?.currentValue !== "accept-edits" && mode?.options?.some((option) => option.value === "accept-edits")) {
        await request("session/set_config_option", { sessionId, configId: mode.id, value: "accept-edits" });
      }
    },
    inspectPrompt: (pid) => {
      const verification = readVerificationError(pid);
      if (!verification) return false;
      writeFileSync(verificationPath, JSON.stringify(verification.url), { mode: 0o600 });
      process.exitCode = 3;
      return true;
    },
  });
}

const [, , mode, promptPath, isContinue] = process.argv;
try {
  if (mode === "login") await login();
  else await run(promptPath, isContinue === "true");
} catch (error) {
  if (mode !== "login") process.stderr.write(`${error instanceof Error ? error.message : "Antigravity failed."}\n`);
  process.exitCode = 1;
}
