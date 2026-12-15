#!/usr/bin/env node
/**
 * In-VM Claude Agent SDK runner for Cloud Worker.
 *
 * Executes inside the E2B microVM next to /workspace and drives the official
 * @anthropic-ai/claude-agent-sdk.
 * Emits one protocol line per event on stdout:
 *
 *   CW1 {"t":"ready","sdk":"...","node":"...","resumed":false}
 *   CW1 {"t":"session","id":"<session_id>","resumed":true|false}
 *   CW1 {"t":"ev","e":{...raw SDK Message...}}
 *   CW1 {"t":"log","m":"diagnostic text"}
 *   CW1 {"t":"result","code":0,"usage":{...}|null,"final":"...","error":"..."}
 *
 * Environment contract (set by the control plane):
 *   CW_PROMPT_FILE   path to the prompt text file (required)
 *   CW_SESSION_FILE  path used to persist the session ID and usage across turns
 *   CW_CONTINUE      "1" to resume the previous session
 *   CW_CWD           working directory for the agent (default /workspace)
 *   CW_MODEL         model override (optional)
 *   CW_EFFORT        reasoning effort: low | medium | high (optional)
 *   CW_SDK_VERSION   installed SDK version (for diagnostics)
 *   ANTHROPIC_BASE_URL     control-plane inference proxy URL
 *   ANTHROPIC_AUTH_TOKEN   short-lived credential for the active turn
 *   CLAUDE_CLI_PATH  optional path to native claude executable
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

function emit(obj) {
  process.stdout.write("CW1 " + JSON.stringify(obj) + "\n");
}

function envStr(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function finish(code) {
  process.exitCode = code;
  const hardExit = setTimeout(() => process.exit(code), 500);
  hardExit.unref();
}

function readSession(path) {
  try {
    const content = readFileSync(path, "utf8").trim();
    return content.startsWith("{") ? JSON.parse(content) : { id: content };
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function saveSession(path, session) {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(session), { mode: 0o600 });
    renameSync(temporaryPath, path);
  } catch {
    emit({ t: "log", m: "Could not save the Claude session for follow-up turns." });
  }
}

// The SDK restores cumulative model usage and cost when resuming a session.
function resultForTurn(result, previous) {
  if (!previous) return result;

  let modelUsage;
  if (previous.modelUsage && result.modelUsage) {
    modelUsage = Object.create(null);
    for (const [model, total] of Object.entries(result.modelUsage)) {
      const baseline = previous.modelUsage[model];
      const usage = {
        inputTokens: Math.max(0, total.inputTokens - (baseline?.inputTokens ?? 0)),
        outputTokens: Math.max(0, total.outputTokens - (baseline?.outputTokens ?? 0)),
        cacheReadInputTokens: Math.max(0, (total.cacheReadInputTokens ?? 0) - (baseline?.cacheReadInputTokens ?? 0)),
        cacheCreationInputTokens: Math.max(0, (total.cacheCreationInputTokens ?? 0) - (baseline?.cacheCreationInputTokens ?? 0)),
      };
      if (Object.values(usage).some(Boolean)) modelUsage[model] = usage;
    }
  }
  const costUsd = Number.isFinite(previous.totalCostUsd) && Number.isFinite(result.total_cost_usd)
    ? Math.max(0, result.total_cost_usd - previous.totalCostUsd)
    : undefined;
  return { ...result, modelUsage, total_cost_usd: costUsd };
}

async function main() {
  const promptFile = envStr("CW_PROMPT_FILE", "");
  if (!promptFile) {
    emit({ t: "result", code: 1, error: "CW_PROMPT_FILE not set" });
    finish(1);
    return;
  }
  const prompt = readFileSync(promptFile, "utf8");

  const sessionFile = envStr("CW_SESSION_FILE", "/home/user/.cloud-worker/claude-session-id");
  const cwd = envStr("CW_CWD", "/workspace");
  const shouldContinue = process.env.CW_CONTINUE === "1";
  const model = process.env.CW_MODEL || undefined;
  const effort = process.env.CW_EFFORT || undefined;

  let sdk;
  try {
    sdk = await import("@anthropic-ai/claude-agent-sdk");
  } catch (err) {
    emit({ t: "log", m: "failed to import @anthropic-ai/claude-agent-sdk: " + (err && err.message) });
    emit({ t: "result", code: 2, error: "claude agent sdk not installed in microVM" });
    finish(2);
    return;
  }

  const options = {
    cwd,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    persistSession: true,
    systemPrompt: { type: "preset", preset: "claude_code" },
    ...(process.env.CW_PERSONAL_SKILLS === "1"
      ? { settingSources: ["user"], skills: "all" }
      : { settingSources: [] }),
    strictMcpConfig: true,
    ...(process.env.CW_MCP_CONFIG ? JSON.parse(process.env.CW_MCP_CONFIG) : {}),
    settings: { disableAllHooks: true },
  };

  if (model && model !== "claude" && model !== "codex") {
    options.model = model;
  }

  if (effort && effort !== "none") {
    options.effort = effort;
  }

  if (process.env.CLAUDE_CLI_PATH) {
    options.pathToClaudeCodeExecutable = process.env.CLAUDE_CLI_PATH;
  }

  const previous = shouldContinue ? readSession(sessionFile) : undefined;
  if (shouldContinue) {
    const id = previous?.id;
    const validId = typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
    if (validId && await sdk.getSessionInfo(id, { dir: cwd })) {
      options.resume = id;
    } else {
      emit({ t: "log", m: "Previous Claude session unavailable. Starting a new session." });
    }
  }

  const resumed = Boolean(options.resume);
  emit({ t: "ready", sdk: envStr("CW_SDK_VERSION", "unknown"), node: process.version, resumed });

  const abort = new AbortController();
  const onAbort = () => abort.abort();
  process.once("SIGTERM", onAbort);
  options.abortController = abort;

  let result;
  let finalMessage;
  let failure;
  const stream = sdk.query({ prompt, options });
  const mcpCalls = new Set();

  try {
    for await (const message of stream) {
      if (message.type === "system" && message.subtype === "init" && message.session_id) {
        emit({ t: "session", id: message.session_id, resumed });
      }

      if (message.type === "result") {
        const sameSession = resumed && message.session_id === options.resume;
        result = resultForTurn(message, sameSession ? previous : undefined);
        if (message.session_id) {
          saveSession(sessionFile, {
            id: message.session_id,
            modelUsage: message.modelUsage,
            totalCostUsd: message.total_cost_usd,
          });
        }
      } else if (message.type === "assistant" && message.message?.content) {
        for (const block of message.message.content) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            finalMessage = block.text.trim();
          }
        }
      }

      // The gateway reports MCP activity without arguments or tool results.
      if (Array.isArray(message.message?.content)) {
        const content = message.message.content.filter((block) => {
          if (block.type === "tool_use" && block.name?.startsWith("mcp__")) {
            mcpCalls.add(block.id);
            return false;
          }
          return block.type !== "tool_result" || !mcpCalls.has(block.tool_use_id);
        });
        if (content.length !== message.message.content.length) {
          emit({ t: "ev", e: { type: message.type, message: { ...message.message, content } } });
          continue;
        }
      }
      emit({ t: "ev", e: message.type === "result" ? result : message });
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  } finally {
    process.removeListener("SIGTERM", onAbort);
    stream.close();
  }

  if (abort.signal.aborted) {
    failure = "Claude execution was cancelled.";
  } else if (result && (result.is_error || result.subtype !== "success")) {
    failure = result.errors?.join("\n") || result.result || result.subtype || failure || "Claude execution error";
  } else if (!result) {
    failure ??= "Claude Agent SDK stopped before reporting a result.";
  }

  const code = failure ? 1 : 0;
  emit({
    t: "result",
    code,
    error: failure,
    usage: result?.usage,
    modelUsage: result?.modelUsage,
    totalCostUsd: result?.total_cost_usd,
    final: code === 0 ? result?.result || finalMessage : undefined,
  });
  finish(code);
}

main().catch((err) => {
  emit({ t: "result", code: 1, error: err && err.message ? err.message : String(err) });
  finish(1);
});
