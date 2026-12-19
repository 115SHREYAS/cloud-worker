import { readFile } from "node:fs/promises";
import { GROK_BUILD_MODELS, StreamEventSchema } from "@cloud-worker/shared";
import type { SandboxManager } from "./sandbox";
import type { AgentSessionConfig, AgentSessionResult } from "./types";

const directory = "/opt/cloud-worker-grok";
const environment = `env -i HOME=/var/lib/cloud-worker-grok USER=user LANG=C.UTF-8 CI=1 PATH=${directory}/node_modules/node-linux-x64/bin:/usr/local/bin:/usr/bin:/bin`;
const commandOptions = { user: "user", cwd: directory };

export async function prepareGrokBuild(sandbox: SandboxManager) {
  const vm = sandbox.sandbox;
  const install = await readFile(new URL("./agent/install-grok-build.sh", import.meta.url), "utf8");
  await vm.commands.run(install.replaceAll("\r", ""), { user: "root", cwd: "/", timeoutMs: 180_000 });
  const runner = await readFile(new URL("./agent/grok-build-runner.mjs", import.meta.url), "utf8");
  await vm.files.write(`${directory}/runner.mjs`, runner, { user: "root" });
  // Refuse to send a login credential to a VM that can't isolate shell tools.
  await vm.commands.run(`${environment} bwrap --ro-bind / / --unshare-pid --proc /proc -- /bin/true &&
    ${environment} node --input-type=module -e 'import "@cursor/sdk"; import "node:sqlite"'`, commandOptions);
}

type GrokConfig = Extract<AgentSessionConfig, { provider: "grok-build" }>;

export async function runGrokBuild(sandbox: SandboxManager, config: GrokConfig, prompt: string, continued: boolean) {
  const { apiKey, model, signal } = config;
  if (!apiKey || !GROK_BUILD_MODELS.some((id) => model === id) || config.mcpServers?.length) {
    throw new Error("Invalid Grok Build configuration.");
  }
  signal?.throwIfAborted();
  let buffer = "";
  let finalMessage: string | undefined;
  let sdkUsage: AgentSessionResult["sdkUsage"];
  let failure = "Grok Build failed. Check your connection and try again.";
  const onStdout = async (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("CWG ") || line.includes(apiKey)) continue;
      let entry;
      try { entry = JSON.parse(line.slice(4)); } catch { continue; }
      const parsed = StreamEventSchema.safeParse({ ...entry, taskId: config.taskId ?? sandbox.sandboxId, timestamp: Date.now() });
      if (!parsed.success) continue;
      const event = parsed.data;
      if (event.type === "error") {
        failure = event.message;
        continue;
      }
      if (event.type === "agent_message") {
        finalMessage = event.append ? ((finalMessage ?? "") + event.message).slice(-65_536) : event.message;
      }
      else if (event.type === "usage") {
        const { inputTokens, cachedInputTokens, outputTokens, totalTokens } = event;
        sdkUsage = { inputTokens, cachedInputTokens, outputTokens, totalTokens };
      } else if (event.type !== "tool_call" && event.type !== "tool_result" && event.type !== "thought") continue;
      await config.onEvent?.([event]);
    }
  };

  // The SDK persists conversation history. Keep credentials out of argv, environment and disk.
  const handle = await sandbox.sandbox.commands.run(`exec ${environment} node runner.mjs`, {
    ...commandOptions, stdin: true, background: true, onStdout, timeoutMs: config.timeoutMs ?? 600_000,
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = () => handle.kill().catch(() => false);
  const cancel = () => {
    void handle.sendStdin("cancel\n").catch(kill);
    killTimer = setTimeout(() => void kill(), 2000);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    await handle.sendStdin(JSON.stringify({ apiKey, model, prompt, continued }) + "\n");
    const result = await handle.wait();
    signal?.throwIfAborted();
    return { exitCode: result.exitCode, stdout: finalMessage ?? "", stderr: "", finalMessage, sdkUsage };
  } catch {
    await kill();
    signal?.throwIfAborted();
    return { exitCode: handle.exitCode ?? null, stdout: "", stderr: failure, sdkUsage };
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearTimeout(killTimer);
  }
}
