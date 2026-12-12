import { readFile } from "node:fs/promises";
import type { SandboxManager } from "./sandbox";

export async function startTurnRelay(
  vm: SandboxManager, token: string, timeoutMs: number, onStdout: (chunk: string) => void,
) {
  const source = await readFile(new URL("./agent/turn-relay.mjs", import.meta.url), "utf8");
  await vm.writeFile("/home/user/.cloud-worker/turn-relay.mjs", source);
  return vm.sandbox.commands.run("node /home/user/.cloud-worker/turn-relay.mjs", {
    cwd: "/home/user", envs: { CW_TURN: token }, background: true, stdin: true, timeoutMs, onStdout,
  });
}

export async function startClaudeTerminal(vm: SandboxManager, onOutput: (chunk: string) => void) {
  const cwd = "/home/user";
  const install = await vm.exec("npm install --prefix /home/user/.local -g @anthropic-ai/claude-code@2.1.346", {
    cwd, timeoutMs: 120_000,
  });
  if (install.exitCode !== 0) throw new Error("Claude Code installation failed.");
  const script = await readFile(new URL("./agent/claude-login.mjs", import.meta.url), "utf8");
  await vm.writeFile("/home/user/.cloud-worker/login.mjs", script);
  return vm.sandbox.commands.run("node /home/user/.cloud-worker/login.mjs", {
    cwd, background: true, stdin: true, timeoutMs: 600_000, onStdout: onOutput,
  });
}
