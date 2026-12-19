import { Agent } from "@cursor/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const sessionFile = join(process.env.HOME, "agent-id");
const controller = new AbortController();
const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const first = await lines.next();
const { apiKey, model, prompt, continued } = JSON.parse(first.value);
void lines.next().then(({ value }) => {
  if (value === "cancel") controller.abort();
});

function emit(event) {
  const payload = JSON.stringify(event).replaceAll(apiKey, "[redacted]");
  process.stdout.write(`CWG ${payload}\n`);
}

const tools = new Map([
  ["shell", "bash"], ["read", "read_file"], ["write", "write_file"], ["edit", "write_file"],
  ["delete", "write_file"], ["grep", "list_dir"], ["glob", "list_dir"], ["ls", "list_dir"],
]);
const pending = new Set();
const text = (value) => typeof value === "string" ? value.slice(0, 8192) : undefined;

function emitTool({ name, call_id: callId, status, args, result }) {
  const tool = tools.get(name);
  if (!tool || !callId) return;
  if (!pending.has(callId)) {
    pending.add(callId);
    emit({ type: "tool_call", callId, tool, args: {
      command: text(args?.command), path: text(args?.path ?? args?.globTarget), query: text(args?.pattern),
    } });
  }
  if (status === "running") return;
  pending.delete(callId);
  const value = result?.value ?? result;
  const exitCode = Number.isSafeInteger(value?.exitCode) ? value.exitCode : undefined;
  const output = [text(value?.stdout), text(value?.stderr)].filter(Boolean).join("\n")
    || text(value?.content) || text(value?.diffString) || text(value?.error?.message) || text(value) || status;
  emit({ type: "tool_result", callId, tool, output: text(output), exitCode,
    isError: status === "error" || result?.status === "error" || (exitCode !== undefined && exitCode !== 0) });
}

async function openAgent() {
  const options = {
    apiKey,
    model: { id: model },
    // The SDK advertises writes through "edit", but can emit a "write" event.
    tools: ["shell", "read", "edit", "delete", "grep", "glob", "ls"],
    local: { cwd: "/workspace", settingSources: [], sandboxOptions: { enabled: true } },
  };
  if (continued) {
    try {
      const id = readFileSync(sessionFile, "utf8").trim();
      // The SDK auto-selects its hosted runtime for bc-* identifiers.
      if (id && !id.startsWith("bc-")) return await Agent.resume(id, options);
    } catch (error) {
      if (error?.code !== "agent_not_found" &&
        (error?.status || error?.name === "AuthenticationError" || error?.isRetryable)) throw error;
    }
    emit({ type: "agent_message", message: "Grok Build could not restore the conversation. Continuing with the current workspace." });
  }
  const agent = await Agent.create(options);
  writeFileSync(sessionFile, agent.agentId, { mode: 0o600 });
  return agent;
}

function describeFailure(error) {
  if (controller.signal.aborted) return "Grok Build was cancelled.";
  if (error?.status === 401 || error?.name === "AuthenticationError" || error?.code === "unauthenticated")
    return "Reconnect Grok Build in Settings to continue.";
  if (error?.status === 429 || error?.name === "RateLimitError" || error?.code === "resource_exhausted")
    return "Grok Build usage limit reached. Try again later.";
  if (error?.status === 403) return "Your Grok Build account does not have access to this model.";
  if (error?.name === "ConfigurationError") return "Grok Build could not configure the selected model or its sandbox.";
  return "Grok Build did not finish the turn. Check your connection and try again.";
}

// Coalesce small SDK text deltas without waiting for a tool or the end of a run.
let transcript = "";
let buffer = "";
let append = false;
let timer;
function flushText(endBlock = true) {
  clearTimeout(timer);
  timer = undefined;
  // Avoid splitting a reflected key across two separately redacted events.
  if (!endBlock) {
    for (let n = 1; n < apiKey.length && n <= buffer.length; n++) {
      if (buffer.endsWith(apiKey.slice(0, n))) return;
    }
  }
  if (buffer) {
    emit({ type: "agent_message", message: buffer, append });
    buffer = "";
    append = true;
  }
  if (endBlock) append = false;
}

let agent;
try {
  agent = await openAgent();
  // Never replay a submitted prompt. The SDK cancels the active run on abort.
  const run = await agent.send(`Read AGENTS.md if present. Leave commits, pushes and PRs to Cloud Worker.\n\n${prompt}`,
    { signal: controller.signal, model: { id: model } });
  for await (const event of run.stream()) {
    if (event.type === "assistant") {
      for (const block of event.message.content) {
        if (block.type !== "text" || !block.text) continue;
        buffer += block.text;
        transcript = (transcript + block.text).slice(-65_536);
        timer ??= setTimeout(() => flushText(false), 200);
      }
    } else if (event.type === "tool_call" || event.type === "thinking") {
      flushText();
      if (event.type === "tool_call") emitTool(event);
      else if (text(event.text)) emit({ type: "thought", thought: text(event.text) });
    }
  }
  flushText();
  const { status, result, error, usage } = await run.wait();
  if (usage) {
    // SDK input excludes both cache reads and writes. Cloud Worker includes both.
    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens } = usage;
    emit({ type: "usage", inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
      cachedInputTokens: cacheReadTokens, outputTokens, totalTokens });
  }
  if (status !== "finished") throw error;
  const final = result?.trim().slice(-65_536);
  if (final && !transcript.trimEnd().endsWith(final)) emit({ type: "agent_message", message: final });
} catch (error) {
  flushText();
  emit({ type: "error", message: describeFailure(error) });
  process.exitCode = 1;
} finally {
  agent?.close();
  input.close();
  process.stdin.destroy();
}
