import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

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

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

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
  const cwd = process.cwd();
  const sessionPath = join(directory, "session-id");
  rmSync(verificationPath, { force: true });
  const child = spawn(binary, [...args, "--sandbox"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const output = createInterface({ input: child.stdout });
  const pending = new Map();
  const tools = new Map();
  let nextId = 0;
  let activeSession;
  let prompting = false;
  let finalMessage = "";

  function failPending(message) {
    for (const { reject } of pending.values()) reject(new Error(message));
    pending.clear();
  }
  child.once("error", () => failPending("Antigravity could not start."));
  child.once("close", () => failPending("Antigravity exited before completing the request."));
  child.stdin.on("error", () => failPending("Antigravity closed its protocol connection."));

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Antigravity did not respond in time."));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    send({ id, method, params });
  });

  output.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.method === "session/request_permission" && message.id !== undefined) {
      // Native rules permit sandboxed commands. Decline actions that require further approval.
      const deny = message.params?.options?.find((option) => option.kind === "reject_once");
      const outcome = deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" };
      send({ id: message.id, result: { outcome } });
    } else if (message?.method === "session/update" && prompting && message.params?.sessionId === activeSession) {
      const update = message.params.update;
      const text = update?.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && update.sessionUpdate === "agent_message_chunk") {
        finalMessage = (finalMessage + text).slice(-65_536);
      } else if (typeof text === "string" && update.sessionUpdate === "agent_thought_chunk") {
        emit({ type: "thought", thought: text.slice(0, 8192) });
      } else if (typeof update?.toolCallId === "string" && update.sessionUpdate === "tool_call") {
        const tool = { execute: "bash", read: "read_file", edit: "write_file" }[update.kind];
        if (!tool) return;
        tools.set(update.toolCallId, tool);
        const path = Array.isArray(update.locations)
          ? update.locations.find((location) => typeof location?.path === "string" && location.path)?.path
          : undefined;
        emit({
          type: "tool_call",
          callId: update.toolCallId,
          tool,
          args: { path, description: String(update.title ?? "").slice(0, 1024) },
        });
      } else if (update?.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status)) {
        const tool = tools.get(update.toolCallId);
        if (!tool) return;
        tools.delete(update.toolCallId);
        emit({ type: "tool_result", callId: update.toolCallId, tool, output: String(update.title ?? "").slice(0, 1024), isError: update.status === "failed" });
      }
    } else if (message?.id !== undefined && typeof message.method === "string") {
      send({ id: message.id, error: { code: -32601, message: "Client method unavailable" } });
    } else if (message?.id !== undefined) {
      const callback = pending.get(message.id);
      if (!callback) return;
      pending.delete(message.id);
      if (message.error) {
        const detail = String(message.error.message ?? "");
        const summary = message.error.code === -32000 || /authenticat|sign.in/i.test(detail)
          ? "Antigravity authentication expired. Start a new task to sign in again."
          : /quota|rate limit|resource.exhausted/i.test(detail)
            ? "Antigravity quota or rate limit reached. Try again after it resets."
            : "Antigravity rejected the ACP request.";
        callback.reject(new Error(summary));
      } else callback.resolve(message.result);
    }
  });

  try {
    const capabilities = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cloud-worker", title: "Cloud Worker", version: "0.1.0" } });
    if (capabilities?.protocolVersion !== 1) throw new Error("Antigravity ACP protocol version is unsupported.");
    const sessionConfig = { cwd, mcpServers: [] };
    let session;
    if (continued) {
      activeSession = readFileSync(sessionPath, "utf8").trim();
      if (!activeSession) throw new Error("The Antigravity session could not be resumed.");
      const agentCapabilities = capabilities.agentCapabilities;
      const method = agentCapabilities?.sessionCapabilities?.resume ? "session/resume" :
        agentCapabilities?.loadSession === true ? "session/load" : undefined;
      if (!method) throw new Error("Antigravity does not support restoring sessions. Start a new task.");
      session = await request(method, { ...sessionConfig, sessionId: activeSession });
    } else {
      session = await request("session/new", sessionConfig);
      activeSession = session?.sessionId;
      if (typeof activeSession !== "string" || !activeSession) throw new Error("Antigravity did not return a session ID.");
      writeFileSync(sessionPath, activeSession, { mode: 0o600 });
    }
    // Antigravity's ACP sessions can start in Default even when CLI settings differ.
    // Approve workspace edits through the advertised mode and keep shell permission rules.
    const mode = session?.configOptions?.find((option) => option.category === "mode" || option.id === "mode");
    if (mode?.currentValue !== "accept-edits" && mode?.options?.some((option) => option.value === "accept-edits")) {
      await request("session/set_config_option", { sessionId: activeSession, configId: mode.id, value: "accept-edits" });
    }
    prompting = true;
    let result;
    let promptError;
    try {
      result = await request("session/prompt", { sessionId: activeSession, prompt: [{ type: "text", text: readFileSync(promptPath, "utf8") }] }, 600_000);
    } catch (error) {
      promptError = error;
    }
    const verification = readVerificationError(child.pid);
    if (verification) {
      writeFileSync(verificationPath, JSON.stringify(verification.url), { mode: 0o600 });
      process.exitCode = 3;
      return;
    }
    if (promptError) throw promptError;
    if (finalMessage.trim()) emit({ type: "agent_message", message: finalMessage.trim() });
    const usage = result?.usage;
    const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
    if (isTokenCount(usage?.inputTokens) && isTokenCount(usage?.outputTokens)) {
      const cachedInputTokens = isTokenCount(usage.cachedReadTokens) ? usage.cachedReadTokens : undefined;
      const inputTokens = usage.inputTokens + (cachedInputTokens ?? 0);
      const outputTokens = usage.outputTokens;
      emit({ type: "usage", inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
    }
    if (result?.stopReason !== "end_turn") throw new Error(`Antigravity stopped before completing the turn (${result?.stopReason === "cancelled" ? "cancelled" : "incomplete"}).`);
  } finally {
    output.close();
    child.kill();
  }
}

const [, , mode, promptPath, isContinue] = process.argv;
try {
  if (mode === "login") await login();
  else await run(promptPath, isContinue === "true");
} catch (error) {
  if (mode !== "login") process.stderr.write(`${error instanceof Error ? error.message : "Antigravity failed."}\n`);
  process.exitCode = 1;
}
