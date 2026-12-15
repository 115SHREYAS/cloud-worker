import { z } from "zod";
import { CLAUDE_SANDBOX_TEMPLATE, SandboxManager, startClaudeTerminal } from "@cloud-worker/sandbox";
import type { ProviderAuthFlow } from "@cloud-worker/shared";
import type { TaskRepository } from "../db/repository.ts";

const readyWindow = 600_000;
const terminal = z.object({
  key: z.string().min(1),
  url: z.string().url().refine((value) => {
    const url = new URL(value);
    return url.origin === "https://claude.ai" && url.pathname === "/oauth/authorize";
  }),
});

interface ReservedSandbox<VM> {
  vm: VM;
  startedAt: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

// A reservation is consumed by exactly one task. It contains a VM handle,
// never a Claude session token. No other task can attach to this workspace.
type TerminalVM = Pick<SandboxManager, "exec" | "setTimeout" | "destroy" | "isDestroyed">;
type Terminal = {
  wait(): Promise<{ exitCode: number }>;
  sendStdin(line: string): Promise<void>;
};

export class ClaudeTerminals<VM extends TerminalVM> {
  private readonly ready = new Map<string, ReservedSandbox<VM>>();

  constructor(
    private readonly provision: () => Promise<VM>,
    private readonly launch: (vm: VM, emit: (chunk: string) => void) => Promise<Terminal>,
  ) {}

  has(userId: string) {
    const entry = this.ready.get(userId);
    return !!entry && entry.expiresAt > Date.now() && !entry.vm.isDestroyed;
  }

  connectedAt(userId: string) {
    const entry = this.ready.get(userId);
    return entry && this.has(userId) ? new Date(entry.expiresAt - readyWindow).toISOString() : null;
  }

  claim(userId: string) {
    const entry = this.ready.get(userId);
    if (!entry || !this.has(userId)) return null;
    this.ready.delete(userId);
    clearTimeout(entry.timer);
    return { vm: entry.vm, startedAt: entry.startedAt };
  }

  release(userId: string) {
    const entry = this.ready.get(userId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.ready.delete(userId);
    void entry.vm.destroy();
  }

  async login(
    repo: TaskRepository, flow: ProviderAuthFlow, signal: AbortSignal,
    attach: (write: (ciphertext: string) => Promise<void>) => void,
  ) {
    const startedAt = Date.now();
    const vm = await this.provision();
    const close = () => void vm.destroy();
    signal.addEventListener("abort", close, { once: true });
    let retained = false;
    try {
      signal.throwIfAborted();
      let buffer = "";
      const handle = await this.launch(vm, (chunk) => {
        if (signal.aborted || flow.phase !== "starting") return;
        buffer += chunk;
        if (!buffer.includes("\n")) return;
        const { key, url } = terminal.parse(JSON.parse(buffer));
        flow.terminalPublicKey = key;
        flow.authorizationUrl = url;
        flow.phase = "waiting_for_user";
        flow.message = "Finish signing in to Claude Code inside your sandbox.";
      });
      attach((line) => handle.sendStdin(line + "\n"));
      const result = await handle.wait();
      signal.throwIfAborted();
      if (result.exitCode !== 0 || Date.now() >= flow.expiresAt) throw new Error("Login failed.");
      flow.phase = "verifying";
      const status = await vm.exec("/home/user/.local/bin/claude auth status --json >/dev/null", { cwd: "/home/user" });
      if (status.exitCode !== 0) throw new Error("Claude Code is signed out.");
      await vm.setTimeout(readyWindow + 15_000);
      signal.throwIfAborted();
      await repo.updateUser(flow.userId, { defaultModel: "claude-code/sonnet", defaultAuthMode: "subscription" });
      signal.throwIfAborted();
      this.release(flow.userId);
      const timer = setTimeout(() => this.release(flow.userId), readyWindow);
      timer.unref();
      this.ready.set(flow.userId, { vm, startedAt, expiresAt: Date.now() + readyWindow, timer });
      retained = true;
      flow.phase = "succeeded";
      flow.message = "Claude Code is ready. Start a task within 10 minutes to use this sandbox.";
    } finally {
      signal.removeEventListener("abort", close);
      if (!retained) await vm.destroy();
    }
  }
}

export const claudeTerminals = new ClaudeTerminals(
  () => SandboxManager.create({
    template: CLAUDE_SANDBOX_TEMPLATE, allowPublicTraffic: false, timeoutMs: 900_000,
  }),
  startClaudeTerminal,
);
