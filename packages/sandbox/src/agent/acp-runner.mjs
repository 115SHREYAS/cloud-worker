import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const toolKinds = new Map([["execute", "bash"], ["read", "read_file"], ["edit", "write_file"], ["search", "list_dir"]]);

function toolArgs(update, tool) {
  const input = update.rawInput;
  const title = typeof update.title === "string" ? update.title.slice(0, 1024) : "";
  const field = (...values) => values.find((value) => typeof value === "string" && value.length > 0)?.slice(0, 8192);
  if (tool === "bash") return { command: field(input?.command, input?.cmd, title) };
  const path = field(input?.filePath, input?.path, update.locations?.[0]?.path);
  if (tool === "list_dir") return { path, query: field(input?.pattern, input?.query, input?.regex, path, title) };
  return { path, description: title };
}

export async function runAcp({
  name, binary, args, env, sessionPath, prompt, continued, describeError, configureSession,
  promptTimeoutMs = 600_000, sessionUpdateError,
}) {
  const cwd = process.cwd();
  const child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const output = createInterface({ input: child.stdout });
  const pending = new Map();
  const tools = new Map();
  let nextId = 0;
  let activeSession;
  let prompting = false;
  let finalMessage = "";

  let connectionError;
  function failPending(message) {
    connectionError = new Error(message);
    for (const { reject } of pending.values()) reject(connectionError);
    pending.clear();
  }
  child.once("error", () => failPending(name + " could not start."));
  child.once("close", () => failPending(name + " exited before completing the request."));
  child.stdin.on("error", () => failPending(name + " closed its protocol connection."));

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    if (connectionError) return reject(connectionError);
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(name + " did not respond in time."));
    }, timeoutMs);
    pending.set(id, {
      method,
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
      // The adapter sets native permissions. Decline actions that require further approval.
      const deny = message.params?.options?.find((option) => option.kind === "reject_once");
      const outcome = deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" };
      send({ id: message.id, result: { outcome } });
    } else if (message?.method === "session/update" && prompting && message.params?.sessionId === activeSession) {
      const update = message.params.update;
      const error = sessionUpdateError?.(update);
      if (error) {
        failPending(error);
        return;
      }
      const text = update?.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && update.sessionUpdate === "agent_message_chunk") {
        finalMessage = (finalMessage + text).slice(-65_536);
      } else if (typeof text === "string" && update.sessionUpdate === "agent_thought_chunk") {
        emit({ type: "thought", thought: text.slice(0, 8192) });
      } else if (typeof update?.toolCallId === "string" && update.sessionUpdate === "tool_call") {
        const tool = toolKinds.get(update.kind);
        if (!tool) return;
        const emitted = update.status !== "pending";
        tools.set(update.toolCallId, { tool, initial: update, emitted });
        if (emitted) emit({ type: "tool_call", callId: update.toolCallId, tool, args: toolArgs(update, tool) });
      } else if (update?.sessionUpdate === "tool_call_update") {
        const call = tools.get(update.toolCallId);
        if (!call) return;
        const { tool, initial } = call;
        if (!call.emitted && ["in_progress", "completed", "failed"].includes(update.status)) {
          // OpenCode can announce a tool before it has parsed the model's arguments.
          const details = { ...initial, ...update };
          emit({ type: "tool_call", callId: update.toolCallId, tool, args: toolArgs(details, tool) });
          call.emitted = true;
        }
        if (update.status !== "completed" && update.status !== "failed") return;
        tools.delete(update.toolCallId);
        const content = Array.isArray(update.content) ? update.content : [];
        const textOutput = content.flatMap((item) =>
          item?.type === "content" && item.content?.type === "text" && typeof item.content.text === "string"
            ? [item.content.text]
            : [],
        ).join("\n");
        const exit = update.rawOutput?.metadata?.exit;
        const exitCode = tool === "bash" && Number.isSafeInteger(exit) ? exit : undefined;
        emit({
          type: "tool_result",
          callId: update.toolCallId,
          tool,
          output: (textOutput || String(update.title ?? "")).slice(0, 8192),
          exitCode,
          isError: update.status === "failed" || (exitCode !== undefined && exitCode !== 0),
        });
      }
    } else if (message?.id !== undefined && typeof message.method === "string") {
      send({ id: message.id, error: { code: -32601, message: "Client method unavailable" } });
    } else if (message?.id !== undefined) {
      const callback = pending.get(message.id);
      if (!callback) return;
      pending.delete(message.id);
      if (message.error) callback.reject(new Error(describeError(message.error, callback.method)));
      else callback.resolve(message.result);
    }
  });

  try {
    const capabilities = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cloud-worker", title: "Cloud Worker", version: "0.1.0" } });
    if (capabilities?.protocolVersion !== 1) throw new Error(name + " ACP protocol version is unsupported.");
    const configs = process.env.CW_MCP_CONFIG ? JSON.parse(process.env.CW_MCP_CONFIG).mcpServers : {};
    const mcpServers = Object.entries(configs).map(([name, { url }]) => ({ name, type: "http", url, headers: [] }));
    const sessionConfig = { cwd, mcpServers };
    let session;
    if (continued) {
      try { activeSession = readFileSync(sessionPath, "utf8").trim(); } catch {}
      if (!activeSession) throw new Error(name + " could not resume the saved session.");
      const agentCapabilities = capabilities.agentCapabilities;
      const method = agentCapabilities?.sessionCapabilities?.resume ? "session/resume" :
        agentCapabilities?.loadSession === true ? "session/load" : undefined;
      if (!method) throw new Error(`${name} does not support restoring sessions. Start a new task.`);
      session = await request(method, { ...sessionConfig, sessionId: activeSession });
    } else {
      session = await request("session/new", sessionConfig);
      activeSession = session?.sessionId;
      if (typeof activeSession !== "string" || !activeSession) throw new Error(name + " did not return a session ID.");
      writeFileSync(sessionPath, activeSession, { mode: 0o600 });
    }
    await configureSession?.(request, activeSession, session);
    prompting = true;
    const result = await request("session/prompt", { sessionId: activeSession, prompt: [{ type: "text", text: prompt }] }, promptTimeoutMs);
    if (finalMessage.trim()) emit({ type: "agent_message", message: finalMessage.trim() });
    const usage = result?.usage;
    const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
    if (isTokenCount(usage?.inputTokens) && isTokenCount(usage?.outputTokens)) {
      const cachedInputTokens = isTokenCount(usage.cachedReadTokens) ? usage.cachedReadTokens : undefined;
      const inputTokens = usage.inputTokens + (cachedInputTokens ?? 0);
      const outputTokens = usage.outputTokens;
      emit({ type: "usage", inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
    }
    if (result?.stopReason !== "end_turn") throw new Error(`${name} stopped before completing the turn (${result?.stopReason === "cancelled" ? "cancelled" : "incomplete"}).`);
  } finally {
    output.close();
    child.kill();
  }
}
