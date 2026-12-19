import { repositoryClient } from "../github/review.ts";
import type { TaskRepository, TaskRecord } from "../db/repository.ts";
import type { EventBus } from "../events/event-bus.ts";
import type { StreamEvent, TaskStatus, TokenUsage, AgentToolName } from "@cloud-worker/shared";
import { ClaudeApiKeySchema, ClaudeCodeModelSchema, GROK_BUILD_MODELS, GrokBuildModelSchema, OpenCodeGoKeySchema, OpenCodeModelSchema, resolveTaskProvider, resolveClaudeModel, type ConnectedProvider } from "@cloud-worker/shared";
import { parseGrokBuildSession } from "../auth/grok-build.ts";
import { claudeTerminals } from "../auth/claude-terminal.ts";
import { openCodeAccess, type OpenCodeAccess } from "../auth/opencode-session.ts";
import {
  SandboxManager, AgentSession, CLAUDE_SANDBOX_TEMPLATE, initWorkspace, installSkills, prepareOpenCode,
  prepareAntigravity, signInToAntigravity, prepareGrokBuild,
  type AgentAuthentication, type McpEndpoint,
} from "@cloud-worker/sandbox";
import { loadSkills } from "../skills.ts";
import { selectedServers } from "../mcp/library.ts";
import { withMcpTurn } from "../mcp/turn.ts";
import { ClaudeInferenceProxy } from "../auth/claude-inference-proxy.ts";
import type { OpenCodeInferenceProxy } from "../auth/opencode-inference-proxy.ts";
import { withSandboxRelay } from "../auth/sandbox-relay.ts";
import type { GitHubTokenManager } from "../github/index.ts";
import { githubGitAuth, resumeContext, saveBranchReview } from "./branch-review.ts";

type TaskCredentials =
  | { provider: "codex"; authJson?: string; apiKey?: string }
  | { provider: "antigravity" }
  | { provider: "grok-build"; apiKey: string }
  | { provider: "claude"; nativeLogin: true }
  | { provider: "opencode"; subscription: () => Promise<OpenCodeAccess> }
  | { provider: "claude" | "opencode"; apiKey: string };

function estimateTokenUsage(stdout: string, stderr: string, prompt: string): TokenUsage {
  const combined = `${stdout}\n${stderr}`;
  const inputMatches = [...combined.matchAll(/(?:input|prompt)\s*tokens?[:\s]+(\d[\d,]*)/gi)];
  const outputMatches = [...combined.matchAll(/(?:output|completion)\s*tokens?[:\s]+(\d[\d,]*)/gi)];

  if (inputMatches.length > 0 && outputMatches.length > 0) {
    const lastInput = inputMatches[inputMatches.length - 1];
    const lastOutput = outputMatches[outputMatches.length - 1];
    if (lastInput && lastOutput && lastInput[1] && lastOutput[1]) {
      const input = parseInt(lastInput[1].replace(/,/g, ""), 10);
      const output = parseInt(lastOutput[1].replace(/,/g, ""), 10);
      const total = input + output;
      const cost = (input * 3 + output * 15) / 1_000_000;
      return {
        inputTokens: input,
        outputTokens: output,
        totalTokens: total,
        estimatedCostUsd: Math.round(cost * 10000) / 10000,
      };
    }
  }

  // Fallback heuristic: 1 token ≈ 4 characters
  const promptTokens = Math.ceil(prompt.length / 4);
  const completionTokens = Math.ceil(stdout.length / 4);
  const totalTokens = promptTokens + completionTokens;
  const estimatedCostUsd = Math.round(((promptTokens * 3 + completionTokens * 15) / 1_000_000) * 10000) / 10000;

  return {
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    totalTokens,
    estimatedCostUsd,
  };
}

function createStdoutEventParser(
  taskId: string,
  emit: (event: StreamEvent) => Promise<void>,
) {
  let lineBuffer = "";
  let activeToolCallId: string | null = null;
  let activeToolName: AgentToolName | null = null;
  let activeToolOutput = "";
  let activeExitCode = 0;
  let isInsideCodexThought = false;
  let codexThoughtBuffer = "";

  const stripAnsi = (text: string) =>
    text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");

  const cleanCommandOutput = (output: string) => {
    return output
      .split("\n")
      .filter((line) => {
        const t = line.trim();
        if (t.startsWith("find: ‘../") || t.startsWith("find: '../")) return false;
        if (t.includes("Permission denied") && (t.includes("/run/") || t.includes("/proc/") || t.includes("/sys/"))) return false;
        return true;
      })
      .join("\n")
      .trim();
  };

  const flushToolResult = async () => {
    if (activeToolCallId && activeToolName) {
      await emit({
        type: "tool_result",
        taskId,
        callId: activeToolCallId,
        tool: activeToolName,
        output: cleanCommandOutput(activeToolOutput),
        exitCode: activeExitCode,
        isError: activeExitCode !== 0,
        timestamp: Date.now(),
      });
      activeToolCallId = null;
      activeToolName = null;
      activeToolOutput = "";
      activeExitCode = 0;
    }
  };

  const flushThought = async () => {
    if (codexThoughtBuffer.trim()) {
      const thought = codexThoughtBuffer.trim();
      codexThoughtBuffer = "";
      if (
        !thought.startsWith("Reading additional input") &&
        !thought.startsWith("OpenAI Codex v") &&
        !thought.startsWith("Workflow note:") &&
        !thought.startsWith("tokens used") &&
        !thought.startsWith("Wrote the commit title")
      ) {
        await emit({
          type: "thought",
          taskId,
          thought,
          timestamp: Date.now(),
        });
      }
    }
  };

  return {
    async feed(chunk: string) {
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() || "";

      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i] ?? "";
        const line = stripAnsi(rawLine).trim();
        if (!line) {
          if (isInsideCodexThought) {
            await flushThought();
            isInsideCodexThought = false;
          }
          continue;
        }

        // Skip MicroVM decor and harness banners
        if (
          line.includes("┌──") ||
          line.includes("└──") ||
          line.includes("Cloud Worker MicroVM") ||
          line.startsWith("Reading additional input") ||
          line.startsWith("OpenAI Codex v") ||
          line.startsWith("workdir:") ||
          line.startsWith("model:") ||
          line.startsWith("provider:") ||
          line.startsWith("approval:") ||
          line.startsWith("sandbox:") ||
          line.startsWith("reasoning effort:") ||
          line.startsWith("reasoning summaries:") ||
          line.startsWith("session id:") ||
          line === "--------" ||
          line === "user" ||
          line.startsWith("Workflow note:") ||
          line === "---" ||
          line === "tokens used" ||
          line.startsWith("Wrote the commit title to /tmp/")
        ) {
          continue;
        }

        // 1. Detect Codex CLI "exec" tool call
        if (line === "exec") {
          await flushToolResult();
          await flushThought();
          isInsideCodexThought = false;

          i++;
          const nextRaw = lines[i] ?? "";
          let cmdLine = stripAnsi(nextRaw).trim();
          const matchIn = cmdLine.match(/^(.*?)\s+in\s+\/workspace$/);
          if (matchIn && matchIn[1]) cmdLine = matchIn[1];
          const matchBash = cmdLine.match(/^\/bin\/bash -lc ["'](.*)["']$/);
          if (matchBash && matchBash[1]) cmdLine = matchBash[1];

          activeToolCallId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          activeToolName = "bash";
          activeExitCode = 0;
          await emit({
            type: "tool_call",
            taskId,
            callId: activeToolCallId,
            tool: "bash",
            args: { command: cmdLine },
            timestamp: Date.now(),
          });
          continue;
        }

        // Check exit code for Codex command
        if (activeToolCallId && line.match(/^(exited \d+|succeeded) in \d+ms:/)) {
          const exitMatch = line.match(/^exited (\d+)/);
          if (exitMatch && exitMatch[1]) {
            activeExitCode = parseInt(exitMatch[1], 10);
          }
          continue;
        }

        // 2. Detect Codex assistant narrative / thought marker
        if (line === "codex") {
          await flushToolResult();
          await flushThought();
          isInsideCodexThought = true;
          continue;
        }

        // Detect Claude / Codex tool markers
        if (
          line.startsWith("⏺") ||
          line.startsWith("•") ||
          line.match(/^(Running command|Executing|Reading file|Editing file|Searching for):/i)
        ) {
          await flushToolResult();

          const content = line.replace(/^[⏺•]\s*/, "").trim();

          if (content.match(/^(bash|running command|executing):\s*/i)) {
            const cmd = content.replace(/^(bash|running command|executing):\s*/i, "").trim();
            activeToolCallId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            activeToolName = "bash";
            await emit({
              type: "tool_call",
              taskId,
              callId: activeToolCallId,
              tool: "bash",
              args: { command: cmd },
              timestamp: Date.now(),
            });
            continue;
          }

          if (content.match(/^(read file|reading|read|view):\s*/i)) {
            const path = content.replace(/^(read file|reading|read|view):\s*/i, "").trim();
            const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            await emit({
              type: "tool_call",
              taskId,
              callId,
              tool: "read_file",
              args: { path },
              timestamp: Date.now(),
            });
            continue;
          }

          if (content.match(/^(edit file|edit|write file|writing|modified):\s*/i)) {
            const path = content.replace(/^(edit file|edit|write file|writing|modified):\s*/i, "").trim();
            const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            await emit({
              type: "tool_call",
              taskId,
              callId,
              tool: "write_file",
              args: { path },
              timestamp: Date.now(),
            });
            continue;
          }

          if (content.match(/^(grep|glob|search|searching for):\s*/i)) {
            const q = content.replace(/^(grep|glob|search|searching for):\s*/i, "").trim();
            const callId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            await emit({
              type: "tool_call",
              taskId,
              callId,
              tool: "list_dir",
              args: { path: q },
              timestamp: Date.now(),
            });
            continue;
          }
        }

        // Detect thinking
        if (line.match(/^(thinking(\.\.\.|:)?|thought:)/i)) {
          await flushToolResult();
          const thoughtText = line.replace(/^(thinking(\.\.\.|:)?|thought:)\s*/i, "").trim();
          if (thoughtText) {
            await emit({
              type: "thought",
              taskId,
              thought: thoughtText,
              timestamp: Date.now(),
            });
          }
          continue;
        }

        // If inside codex narrative / thought
        if (isInsideCodexThought) {
          codexThoughtBuffer += rawLine + "\n";
          continue;
        }

        // If accumulating output for active tool
        if (activeToolCallId) {
          activeToolOutput += rawLine + "\n";
        }
      }
    },
    async end() {
      await flushToolResult();
      await flushThought();
    },
  };
}

export class TaskWorker {
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeSandboxes = new Map<string, SandboxManager>();
  private readonly pendingPrompts = new Map<string, string[]>();
  private readonly promptResolvers = new Map<string, (prompt: string | null) => void>();
  private readonly verificationRetries = new Map<string, {
    challengeId: string;
    expiresAt: number;
    signal: AbortSignal;
    retry: () => void;
  }>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionStartTimes = new Map<string, number>();
  private readonly sessions = new Map<string, { resumedAt?: number; revision?: string; finished: Promise<void> }>();
  private readonly maxTaskDurationMs: number;
  private readonly maxSessionDurationMs: number = 3300_000; // 55 minutes hard cap for E2B instance
  private readonly idleTimeoutMs: number = 600_000; // 10 minutes warm idle window
  private readonly e2bApiKey?: string;

  constructor(
    private readonly repo: TaskRepository,
    private readonly eventBus: EventBus,
    private readonly tokenManager?: GitHubTokenManager,
    maxTaskDurationMs = 900_000,
    e2bApiKey?: string,
    private readonly claudeProxy?: ClaudeInferenceProxy,
    private readonly openCode?: { proxy: OpenCodeInferenceProxy; template: string },
    private readonly grokBuildTemplate?: string,
  ) {
    this.maxTaskDurationMs = maxTaskDurationMs;
    this.e2bApiKey = e2bApiKey;
  }

  public getActiveSandbox(taskId: string): SandboxManager | undefined {
    return this.activeSandboxes.get(taskId);
  }

  public getAntigravityVerification(taskId: string) {
    const pending = this.verificationRetries.get(taskId);
    if (!pending || pending.signal.aborted || pending.expiresAt <= Date.now()) return null;
    return { challengeId: pending.challengeId, expiresAt: pending.expiresAt };
  }

  public retryAntigravityVerification(taskId: string, challengeId: string): boolean {
    const pending = this.verificationRetries.get(taskId);
    if (!pending || pending.challengeId !== challengeId || pending.signal.aborted || pending.expiresAt <= Date.now()) return false;
    this.verificationRetries.delete(taskId);
    pending.retry();
    return true;
  }

  private async waitForAntigravityVerification(taskId: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || timeoutMs <= 0) return false;
    const expiresAt = Date.now() + timeoutMs;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let stopWaiting = () => {};
    try {
      const retry = new Promise<boolean>((resolve) => {
        stopWaiting = () => resolve(false);
        deadline.addEventListener("abort", stopWaiting, { once: true });
        this.verificationRetries.set(taskId, {
          challengeId: crypto.randomUUID(),
          expiresAt,
          signal: deadline,
          retry: () => resolve(true),
        });
      });
      await this.updateStatus(taskId, "awaiting_verification", "Google requires account verification before Antigravity can run this turn.");
      return await retry;
    } finally {
      deadline.removeEventListener("abort", stopWaiting);
      this.verificationRetries.delete(taskId);
    }
  }

  public queueFollowUp(taskId: string, prompt: string): { queued: boolean; message: string } {
    const trimmed = prompt.trim();
    if (!trimmed) {
      return { queued: false, message: "Prompt cannot be empty" };
    }

    // 1. If worker is waiting in warm idle, wake it up immediately!
    const resolver = this.promptResolvers.get(taskId);
    if (resolver) {
      const timer = this.idleTimers.get(taskId);
      if (timer) {
        clearTimeout(timer);
        this.idleTimers.delete(taskId);
      }
      this.promptResolvers.delete(taskId);
      resolver(trimmed);
      return { queued: false, message: "Follow-up prompt accepted. Executing in warm sandbox." };
    }

    // 2. If worker is actively running a turn, queue it for next turn!
    const queue = this.pendingPrompts.get(taskId);
    if (this.activeControllers.has(taskId) && queue) {
      queue.push(trimmed);

      // Persist latest queuedPrompt on task record so refresh / UI knows
      this.repo.updateTask(taskId, { queuedPrompt: trimmed }).catch((err) => {
        console.warn(`[task-worker] Failed to record queuedPrompt for ${taskId}:`, err);
      });

      return {
        queued: true,
        message: "Prompt queued. It will execute as soon as the current turn finishes.",
      };
    }

    return { queued: false, message: "Task session is not active." };
  }

  public async finishForReview(taskId: string, revision: string): Promise<boolean> {
    const session = this.sessions.get(taskId);
    if (session?.revision !== revision || !this.finishSession(taskId)) return false;
    await session.finished;
    return true;
  }

  public finishSession(taskId: string): boolean {
    const resolver = this.promptResolvers.get(taskId);
    if (resolver) {
      const timer = this.idleTimers.get(taskId);
      if (timer) {
        clearTimeout(timer);
        this.idleTimers.delete(taskId);
      }
      this.promptResolvers.delete(taskId);
      this.pendingPrompts.delete(taskId);
      resolver(null); // Signal clean exit
      return true;
    }
    return false;
  }

  private waitForFollowUp(taskId: string, timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.idleTimers.delete(taskId);
        this.promptResolvers.delete(taskId);
        this.pendingPrompts.delete(taskId);
        resolve(null);
      }, timeoutMs);

      this.idleTimers.set(taskId, timer);
      this.promptResolvers.set(taskId, (prompt: string | null) => {
        clearTimeout(timer);
        this.idleTimers.delete(taskId);
        this.promptResolvers.delete(taskId);
        resolve(prompt);
      });
    });
  }

  public async processTask(taskId: string, resumedAt?: number): Promise<void> {
    // The previous run can still be flushing its final events when a user resumes.
    const prior = this.sessions.get(taskId);
    if (prior && resumedAt && prior.resumedAt !== resumedAt) await prior.finished;
    const task = await this.repo.getTask(taskId);
    if (!task) {
      console.error(`[task-worker] Task ${taskId} not found`);
      return;
    }

    if (task.resumedAt !== resumedAt || task.status === "cancelled" || task.status === "completed") {
      return;
    }

    // A worker already owns this task in this process; a duplicate delivery
    // must not start a second execution alongside it.
    if (this.activeControllers.has(taskId)) {
      return;
    }

    // Guard against queue redelivery after a server restart: BullMQ re-enqueues
    // jobs whose worker process died mid-flight (e.g. a task parked in the
    // warm-input window). Re-executing would spend the owner's tokens again and
    // fork the working branch history, so orphaned in-flight tasks fail instead.
    if (task.status !== "pending") {
      const interruptMsg =
        "Task execution was interrupted by a server restart before it could finish. Start a new task to continue.";
      await this.repo.updateTask(taskId, {
        status: "failed",
        error: interruptMsg,
        completedAt: new Date().toISOString(),
        warmExpiresAt: undefined,
        queuedPrompt: undefined,
      });
      await this.emitAndLog({
        type: "status",
        taskId,
        resumedAt,
        status: "failed",
        message: interruptMsg,
        timestamp: Date.now(),
      });
      await this.emitAndLog({
        type: "error",
        taskId,
        resumedAt,
        message: interruptMsg,
        timestamp: Date.now(),
      });
      return;
    }

    let resolveSession!: () => void;
    const finished = new Promise<void>(resolve => { resolveSession = resolve; });
    const session = { resumedAt, finished, revision: task.review?.revision };
    this.sessions.set(taskId, session);
    const controller = new AbortController();
    this.activeControllers.set(taskId, controller);
    this.sessionStartTimes.set(taskId, Date.now());
    this.pendingPrompts.set(taskId, []);

    let isTimedOut = false;
    const onTimeout = () => {
      isTimedOut = true;
      controller.abort("Task execution timed out (exceeded maximum 1-hour session limit)");
      const activeSb = this.activeSandboxes.get(taskId);
      if (activeSb) {
        activeSb
          .destroy()
          .catch((err) =>
            console.warn(`[task-worker] Failed to destroy sandbox on timeout for task ${taskId}:`, err),
          );
      }
    };
    let timeoutHandle = setTimeout(onTimeout, this.maxSessionDurationMs);

    let sandbox: SandboxManager | undefined;

    try {
      // 1. Mark task as provisioning
      await this.updateStatus(taskId, "provisioning", "Allocating Firecracker microVM");

      // 2. Determine agent provider and credentials
      const provider = resolveTaskProvider(task.model);
      const grokModel = provider === "grok-build" ? GrokBuildModelSchema.parse(task.model) : undefined;
      if (grokModel && (!GROK_BUILD_MODELS.some(id => id === grokModel) || task.mcpServers?.length || task.reasoningEffort)) {
        throw new Error("Choose a supported Grok Build subscription model without MCP servers or reasoning overrides.");
      }
      const openCode = provider === "opencode" ? OpenCodeModelSchema.parse(task.model) : undefined;
      const native = ClaudeCodeModelSchema.safeParse(task.model).data;
      const credentials: TaskCredentials | null = provider === "antigravity"
        ? { provider }
        : native
          ? { provider: "claude", nativeLogin: true }
          : await this.resolveCredentials(provider, task.userId);
      if (!credentials) {
        const errorMsg = {
          claude: "Claude requires a Claude Console API key. Add it in Settings.",
          opencode: "Sign in to OpenCode Go or add an OpenCode Console API key in Settings → Provider.",
          codex: "Please connect your ChatGPT account or add an OpenAI API key in Settings.",
          antigravity: "Start a new task to sign in to Google.",
          "grok-build": "Sign in to Grok Build in Settings to continue.",
        }[provider];
        await this.repo.updateTask(taskId, {
          status: "failed",
          error: errorMsg,
          completedAt: new Date().toISOString(),
        });
        await this.updateStatus(taskId, "failed", errorMsg);
        await this.emitAndLog({
          type: "error",
          taskId,
          message: errorMsg,
          timestamp: Date.now(),
        });
        return;
      }
      if ("subscription" in credentials && !openCode?.go) {
        throw new Error("Choose a Go model to use your OpenCode subscription.");
      }
      if (openCode && !task.repo.installationId) {
        throw new Error("OpenCode requires a connected GitHub repository.");
      }
      const goRuntime = openCode?.go ? this.openCode : undefined;
      const proxy = this.claudeProxy ?? new ClaudeInferenceProxy(new URL("https://worker.invalid"));

      // 3. Provision isolated microVM
      const e2bApiKey = this.e2bApiKey || process.env.E2B_API_KEY;
      if (native) {
        const reservation = task.userId && claudeTerminals.claim(task.userId);
        if (!reservation) throw new Error("This Claude Code sandbox expired or is already in use. Sign in again in Settings → Provider.");
        sandbox = reservation.vm;
        const remaining = this.maxSessionDurationMs - (Date.now() - reservation.startedAt);
        if (remaining <= 60_000) throw new Error("Claude Code sandbox expired. Sign in again.");
        this.sessionStartTimes.set(taskId, reservation.startedAt);
        clearTimeout(timeoutHandle);
        timeoutHandle = setTimeout(onTimeout, remaining);
        await sandbox.setTimeout(remaining);
      } else {
        sandbox = await SandboxManager.create({
          apiKey: e2bApiKey,
          template: grokModel ? this.grokBuildTemplate :
            goRuntime?.template ?? (provider === "claude" || provider === "opencode" ? CLAUDE_SANDBOX_TEMPLATE : undefined),
          allowPublicTraffic: provider === "claude" || provider === "opencode" || grokModel ? false : undefined,
          blockPrivateEgress: provider === "grok-build",
          timeoutMs: openCode || grokModel ? this.maxSessionDurationMs : this.maxTaskDurationMs,
        });
      }
      const taskSandbox = sandbox;

      this.activeSandboxes.set(taskId, sandbox);
      await this.repo.updateTask(taskId, { sandboxId: sandbox.sandboxId });

      if (controller.signal.aborted) {
        if (isTimedOut) {
          const timeoutMsg = `Task timed out after ${Math.round(this.maxTaskDurationMs / 1000)}s`;
          await this.repo.updateTask(taskId, {
            status: "failed",
            error: timeoutMsg,
            completedAt: new Date().toISOString(),
          });
          await this.updateStatus(taskId, "failed", timeoutMsg);
        } else {
          await this.updateStatus(taskId, "cancelled", "Task was cancelled before execution");
        }
        return;
      }

      // 4. Initialize workspace environment inside microVM
      await this.updateStatus(taskId, "cloning", "Preparing workspace and git environment");
      const initResult = await initWorkspace(sandbox);
      if (!initResult.firewallConfigured) {
        console.warn(`[task-worker] Warning: Egress firewall could not be applied in sandbox for task ${taskId}`);
      }

      if (provider === "antigravity") {
        await prepareAntigravity(sandbox);
        controller.signal.throwIfAborted();
        await this.updateStatus(taskId, "awaiting_auth", "Sign in to Google to start this Antigravity task.");
        await signInToAntigravity(sandbox);
        controller.signal.throwIfAborted();
        await this.updateStatus(taskId, "cloning", "Cloning the GitHub repository");
      }

      if (grokModel) {
        await this.updateStatus(taskId, "cloning", "Preparing Grok Build and verifying sandbox support");
        await prepareGrokBuild(sandbox);
        controller.signal.throwIfAborted();
      }

      // Clone target repository or initialize clean git workspace
      await this.setupRepository(sandbox, task);
      if (openCode) {
        const { owner, repo } = task.repo;
        const resetRemote = await sandbox.exec(`git remote set-url origin "https://github.com/${owner}/${repo}.git"`);
        if (resetRemote.exitCode !== 0) throw new Error("Could not prepare the repository remote for OpenCode.");
        if (goRuntime) {
          const servers = task.userId && task.mcpServers?.length
            ? await selectedServers(this.repo, task.userId, task.mcpServers) : [];
          await prepareOpenCode(sandbox, goRuntime.proxy.baseUrl, openCode.model, servers);
        }
      }

      // 5. Switch to working branch
      const currentBranch = await sandbox.exec("git rev-parse --abbrev-ref HEAD");
      if (currentBranch.stdout.trim() !== task.workingBranch) {
        if (task.resumedAt) throw new Error("Could not restore the saved working branch.");
        const checkout = await sandbox.exec(`git checkout -B "${task.workingBranch}"`, { cwd: "/workspace" });
        if (checkout.exitCode !== 0) throw new Error("Could not prepare the task working branch.");
      }

      if (controller.signal.aborted) {
        if (isTimedOut) {
          const timeoutMsg = `Task timed out after ${Math.round(this.maxTaskDurationMs / 1000)}s`;
          await this.repo.updateTask(taskId, {
            status: "failed",
            error: timeoutMsg,
            completedAt: new Date().toISOString(),
          });
          await this.updateStatus(taskId, "failed", timeoutMsg);
        } else {
          await this.updateStatus(taskId, "cancelled", "Task was cancelled before execution");
        }
        return;
      }

      let skillCount = 0;
      if (task.userId && task.skillRevision && (provider === "codex" || provider === "claude")) {
        const library = await loadSkills(this.repo, task.userId);
        if (library.revision !== task.skillRevision) {
          throw new Error("Your personal skills changed while this task was queued. Start a new task to use the current library.");
        }
        skillCount = await installSkills(sandbox, provider, library.skills);
        if (skillCount) {
          await this.updateStatus(taskId, "cloning", `Installed ${skillCount} personal skill${skillCount === 1 ? "" : "s"} for ${provider}`);
        }
      }

      // 6. Start agent execution loop (multi-turn follow-up loop)
      let turn = (task.currentTurn ?? 0) + 1;
      let currentPrompt = task.resumedAt ? task.queuedPrompt : task.prompt;
      if (!currentPrompt) throw new Error("Missing review instructions.");
      let restoredPrompt = task.resumedAt
        ? resumeContext(await this.repo.getLogs(taskId), task.prompt, currentPrompt)
        : undefined;
      let retryingVerification = false;
      const pullRequestUrl = task.pullRequestUrl;
      let lastFinalMessage: string | undefined;
      let cumulativeUsage = task.tokenUsage;

      while (!controller.signal.aborted) {
        // Enforce 55-minute session ceiling to guard against the 1-hour E2B microVM hard limit
        const sessionStart = this.sessionStartTimes.get(taskId) || Date.now();
        const sessionElapsed = Date.now() - sessionStart;
        const remainingSessionMs = this.maxSessionDurationMs - sessionElapsed;
        if (remainingSessionMs <= 60_000) {
          if (retryingVerification) throw new Error("The sandbox expired before Antigravity could retry the turn.");
          console.warn(`[task-worker] Session time ceiling reached for ${taskId} (${Math.round(sessionElapsed / 60000)}m)`);
          await this.emitAndLog({
            type: "status",
            taskId,
            status: "running",
            message: "Session time limit (55m) reached. Finalizing task before microVM expiration.",
            timestamp: Date.now(),
          });
          break;
        }

        // Update task state for the active turn
        if (!retryingVerification) {
          await this.repo.updateTask(taskId, {
            currentTurn: turn,
            status: "running",
            queuedPrompt: undefined,
            warmExpiresAt: undefined,
          });
        }
        await this.updateStatus(
          taskId,
          "running",
          retryingVerification ? "Retrying the Antigravity turn"
            : turn === 1 ? `Running ${provider} agent harness` : `Running follow-up turn ${turn}`,
        );
        if (!retryingVerification) {
          await this.emitAndLog({
            type: "turn_start",
            taskId,
            turn,
            prompt: currentPrompt,
            timestamp: Date.now(),
          });
        }

        const stdoutParser = createStdoutEventParser(taskId, async (event) => {
          await this.emitAndLog(event);
        });

        const freshSandbox = restoredPrompt !== undefined && !retryingVerification;
        const agentPrompt = restoredPrompt ?? currentPrompt;
        const isContinue = turn > 1 || retryingVerification;
        const runAgent = (agentAuth: AgentAuthentication, mcpServers: McpEndpoint[]) => AgentSession.create(taskSandbox, {
          ...agentAuth,
          mcpServers,
          hasPersonalSkills: skillCount > 0,
          model: grokModel ?? native?.slice("claude-code/".length) ?? openCode?.model ?? (provider === "claude" ? resolveClaudeModel(task.model) : task.model),
          reasoningEffort: task.reasoningEffort,
          workingBranch: task.workingBranch,
          baseBranch: task.repo.branch,
          signal: controller.signal,
          isContinue,
          taskId,
          onEvent: async (events) => {
            for (const event of events) {
              await this.emitAndLog(event);
            }
          },
          onStdout: async (data) => {
            await this.emitAndLog({
              type: "stdout",
              taskId,
              data,
              timestamp: Date.now(),
            });
            await stdoutParser.feed(data).catch(() => {});
          },
          onStderr: async (data) => {
            await this.emitAndLog({
              type: "stderr",
              taskId,
              data,
              timestamp: Date.now(),
            });
            await stdoutParser.feed(data).catch(() => {});
          },
        }).run(agentPrompt, { isContinue, freshSandbox });

        const runTurn = async (mcpServers: McpEndpoint[]) => {
          if (credentials.provider === "grok-build") {
            // A queued turn must never inherit a disconnected or replaced account.
            const current = await this.resolveCredentials("grok-build", task.userId);
            if (current?.provider !== "grok-build" || current.apiKey !== credentials.apiKey) {
              throw new Error("The Grok Build connection changed or expired. Reconnect and resume the task.");
            }
            controller.signal.throwIfAborted();
            return runAgent(current, []);
          }
          if (credentials.provider === "codex" || credentials.provider === "antigravity" || "nativeLogin" in credentials) {
            return runAgent(credentials, mcpServers);
          }
          const credential = "apiKey" in credentials ? credentials.apiKey : credentials.subscription;
          if (goRuntime && openCode) {
            return goRuntime.proxy.withTurn(credential, taskId, remainingSessionMs, controller.signal,
              (connection) => runAgent({ provider: "opencode", openCodeProxy: connection }, mcpServers), openCode.model);
          }
          return proxy.withTurn(credential, remainingSessionMs, controller.signal,
            (connection) => this.claudeProxy
              ? runAgent({ provider: "claude", claudeProxy: connection }, mcpServers)
              : withSandboxRelay(taskSandbox, proxy, connection, remainingSessionMs,
                  (local) => runAgent({ provider: "claude", claudeProxy: local }, mcpServers)),
            openCode && { ...openCode, sessionId: taskId },
          );
        };
        const result = provider === "antigravity" || grokModel
          ? await runTurn([])
          : await withMcpTurn(
              taskSandbox, this.repo, task, remainingSessionMs, controller.signal,
              (message) => this.emitAndLog({ type: "status", taskId, status: "running", message, timestamp: Date.now() }),
              runTurn,
            );
        await stdoutParser.end().catch(() => {});
        if (result.needsAntigravityVerification) {
          if (controller.signal.aborted || (await this.repo.getTask(taskId))?.status === "cancelled") return;
          const timeLeftMs = this.maxSessionDurationMs - (Date.now() - sessionStart) - 60_000;
          const waitMs = Math.min(this.idleTimeoutMs, this.maxTaskDurationMs, timeLeftMs);
          retryingVerification = await this.waitForAntigravityVerification(taskId, waitMs, controller.signal);
          controller.signal.throwIfAborted();
          if (!retryingVerification) throw new Error("Google verification timed out. Start a new Antigravity task after verifying your account.");
          continue;
        }
        restoredPrompt = undefined;
        retryingVerification = false;
        if (result.finalMessage) {
          lastFinalMessage = result.finalMessage;
        }

        // 7. Persist refreshed subscription tokens under the task owner. Credentials
        // can only come from the owner's own record, so attribution is always safe.
        if (result.refreshedAuthJson && task.userId && credentials.provider === "codex") {
          await this.repo.saveAuthSession(
            credentials.provider,
            result.refreshedAuthJson,
            task.userId,
            "subscription",
          );
          console.log(`[task-worker] Updated refreshed auth session for ${provider}`);
        }

        // Subscription usage comes from the SDK. CLI dollar estimates do not apply to Grok Build.
        const turnUsage: TokenUsage | undefined = result.sdkUsage ??
          (grokModel ? undefined : estimateTokenUsage(result.stdout, result.stderr, currentPrompt));
        if (turnUsage) {
          const inputTokens = (cumulativeUsage?.inputTokens ?? 0) + turnUsage.inputTokens;
          const outputTokens = (cumulativeUsage?.outputTokens ?? 0) + turnUsage.outputTokens;
          const cost = (cumulativeUsage?.estimatedCostUsd ?? 0) + (turnUsage.estimatedCostUsd ?? 0);
          cumulativeUsage = {
            inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
            ...(!grokModel && { estimatedCostUsd: Math.round(cost * 10000) / 10000 }),
          };
        }

        if (controller.signal.aborted) {
          if (isTimedOut) {
            await this.updateStatus(taskId, "failed", `Task timed out after ${Math.round(this.maxSessionDurationMs / 1000)}s`);
          } else {
            await this.updateStatus(taskId, "cancelled", "Task cancelled by user");
          }
          return;
        }

        if (result.exitCode === 0) {
          const review = await saveBranchReview(
            sandbox, this.repo, task, turn, currentPrompt, cumulativeUsage,
            () => this.repositoryToken(task, task.repo.installationId!),
          );
          await this.emitAndLog({ type: "review", taskId, review, timestamp: Date.now() });

          // Evaluate remaining session lifetime for follow-up wait
          const nowElapsed = Date.now() - (this.sessionStartTimes.get(taskId) || Date.now());
          const maxWaitMs = Math.min(this.idleTimeoutMs, Math.max(0, this.maxSessionDurationMs - nowElapsed));

          if (maxWaitMs <= 30_000) {
            await this.emitAndLog({
              type: "status",
              taskId,
              status: "running",
              message: "Session approaching 1-hour microVM limit. Finalizing task.",
              timestamp: Date.now(),
            });
            break;
          }

          // 1. Check if user already queued a prompt during turn execution!
          const queuedList = this.pendingPrompts.get(taskId) || [];
          if (queuedList.length > 0) {
            const nextPrompt = queuedList.shift()!;
            await this.repo.updateTask(taskId, { queuedPrompt: undefined });
            await this.emitAndLog({
              type: "status",
              taskId,
              status: "running",
              message: `Dispatching queued follow-up prompt immediately: "${nextPrompt.slice(0, 80)}"`,
              timestamp: Date.now(),
            });
            turn++;
            currentPrompt = nextPrompt;
            continue;
          }

          // 2. Otherwise enter warm idle state for up to 10 minutes
          const warmExpiresAt = new Date(Date.now() + maxWaitMs).toISOString();
          // A follow-up can arrive as soon as the waiting status is visible.
          session.revision = review.revision;
          const followUp = this.waitForFollowUp(taskId, maxWaitMs);
          await this.repo.updateTask(taskId, {
            status: "waiting_input",
            warmExpiresAt,
          });
          await this.updateStatus(
            taskId,
            "waiting_input",
            `Sandbox warm for ${Math.round(maxWaitMs / 60000)}m. Enter follow-up prompt or finish.`,
          );

          const followUpPrompt = await followUp;

          if (controller.signal.aborted) {
            break;
          }

          if (followUpPrompt) {
            turn++;
            currentPrompt = followUpPrompt;
            await this.repo.updateTask(taskId, { warmExpiresAt: undefined });
            continue;
          } else {
            // User requested finish or warm idle window expired
            break;
          }
        } else {
          // Agent returned non-zero exit code
          const errorMsg = result.stderr.trim() || `Agent process exited with code ${result.exitCode}`;
          await this.repo.updateTask(taskId, {
            status: "failed",
            error: errorMsg,
            completedAt: new Date().toISOString(),
            tokenUsage: cumulativeUsage,
          });
          await this.emitAndLog({
            type: "status",
            taskId,
            status: "failed",
            message: errorMsg,
            timestamp: Date.now(),
          });
          await this.emitAndLog({
            type: "error",
            taskId,
            message: errorMsg,
            timestamp: Date.now(),
          });
          return;
        }
      }

      // Reached when multi-turn loop completes cleanly
      if (!controller.signal.aborted) {
        const completedAt = new Date().toISOString();
        await this.repo.updateTask(taskId, {
          status: "completed",
          completedAt,
          tokenUsage: cumulativeUsage,
          warmExpiresAt: undefined,
        });

        await this.emitAndLog({
          type: "status",
          taskId,
          status: "completed",
          message: pullRequestUrl
            ? `Task completed (${turn} turn${turn > 1 ? "s" : ""}). PR: ${pullRequestUrl}`
            : `Task completed (${turn} turn${turn > 1 ? "s" : ""}).`,
          pullRequestUrl,
          timestamp: Date.now(),
        });

        await this.emitAndLog({
          type: "done",
          taskId,
          summary:
            lastFinalMessage ||
            `Task finished successfully across ${turn} turn${turn > 1 ? "s" : ""}`,
          pullRequestUrl,
          tokenUsage: cumulativeUsage,
          timestamp: Date.now(),
        });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (isTimedOut) {
          const timeoutMsg = `Task timed out after ${Math.round(this.maxTaskDurationMs / 1000)}s`;
          await this.repo.updateTask(taskId, {
            status: "failed",
            error: timeoutMsg,
            completedAt: new Date().toISOString(),
          });
          await this.updateStatus(taskId, "failed", timeoutMsg);
          await this.emitAndLog({
            type: "error",
            taskId,
            message: timeoutMsg,
            timestamp: Date.now(),
          });
        } else {
          console.log(`[task-worker] Task ${taskId} was aborted; retaining cancelled status.`);
        }
        return;
      }

      const errorMsg = err instanceof Error ? err.message : String(err);
      if (resolveTaskProvider(task.model) === "antigravity" && (await this.repo.getTask(taskId))?.status === "cancelled") return;
      console.error(`[task-worker] Execution error for task ${taskId}:`, err);

      await this.repo.updateTask(taskId, {
        status: "failed",
        error: errorMsg,
        completedAt: new Date().toISOString(),
      });

      await this.emitAndLog({
        type: "status",
        taskId,
        status: "failed",
        message: errorMsg,
        timestamp: Date.now(),
      });

      await this.emitAndLog({
        type: "error",
        taskId,
        message: errorMsg,
        timestamp: Date.now(),
      });
    } finally {
      clearTimeout(timeoutHandle);
      const idleTimer = this.idleTimers.get(taskId);
      if (idleTimer) {
        clearTimeout(idleTimer);
        this.idleTimers.delete(taskId);
      }
      this.promptResolvers.delete(taskId);
      this.pendingPrompts.delete(taskId);
      this.sessionStartTimes.delete(taskId);
      this.activeControllers.delete(taskId);
      this.activeSandboxes.delete(taskId);
      this.sessions.delete(taskId);
      resolveSession();

      // Clean up sandbox VM
      if (sandbox) {
        try {
          await sandbox.destroy();
        } catch (destroyErr) {
          console.warn(`[task-worker] Failed to destroy sandbox ${sandbox.sandboxId}:`, destroyErr);
        }
      }
    }
  }

  public cancel(taskId: string): boolean {
    const timer = this.idleTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(taskId);
    }
    const resolver = this.promptResolvers.get(taskId);
    if (resolver) {
      this.promptResolvers.delete(taskId);
      resolver(null);
    }
    this.pendingPrompts.delete(taskId);
    this.sessionStartTimes.delete(taskId);

    const controller = this.activeControllers.get(taskId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(taskId);
      const sandbox = this.activeSandboxes.get(taskId);
      if (sandbox) {
        sandbox.destroy().catch((err) => console.warn(`[task-worker] Error destroying sandbox on cancel:`, err));
        this.activeSandboxes.delete(taskId);
      }
      return true;
    }
    return false;
  }


  private async resolveCredentials(
    provider: ConnectedProvider,
    userId?: string,
  ): Promise<TaskCredentials | null> {
    // Only the task owner's own connected credentials may run a task. There is
    // deliberately no fallback to a shared "default" account, server environment
    // keys, or host credential files — borrowing those would spend the operator's
    // subscription on other users' tasks.
    if (!userId) {
      return null;
    }

    const userRecord = await this.repo.getAuthSessionRecord(provider, userId);
    if (!userRecord?.authJson.trim()) {
      return null;
    }

    if (provider === "grok-build") {
      const session = userRecord.authMode === "subscription" && parseGrokBuildSession(userRecord.authJson);
      return session ? { provider, apiKey: session.apiKey } : null;
    }
    if (provider === "opencode" && userRecord.authMode === "subscription") {
      await openCodeAccess(this.repo, userId);
      return { provider, subscription: () => openCodeAccess(this.repo, userId) };
    }
    if (provider !== "codex") {
      const apiKey = (provider === "claude" ? ClaudeApiKeySchema : OpenCodeGoKeySchema).safeParse(userRecord.authJson);
      return userRecord.authMode === "api_key" && apiKey.success ? { provider, apiKey: apiKey.data } : null;
    }
    if (userRecord.authMode === "api_key") {
      return { provider, apiKey: userRecord.authJson };
    }
    return { provider, authJson: userRecord.authJson };
  }

  private async repositoryToken(task: TaskRecord, installationId: number): Promise<string> {
    await repositoryClient(this.repo, task, this.tokenManager);
    return this.tokenManager!.getInstallationToken(installationId, task.repo.repo);
  }

  private async setupRepository(sandbox: SandboxManager, task: TaskRecord): Promise<void> {
    const { owner, repo, branch, baseCommit, installationId } = task.repo;

    const githubToken = installationId
      ? await this.repositoryToken(task, installationId)
      : undefined;

    const provider = resolveTaskProvider(task.model);
    const githubUrl = `https://github.com/${owner}/${repo}.git`;
    const gitAuth = (provider === "antigravity" || provider === "grok-build") && githubToken ? githubGitAuth(githubUrl, githubToken) : undefined;
    const cloneUrl = githubToken && !gitAuth
      ? `https://x-access-token:${githubToken}@github.com/${owner}/${repo}.git`
      : githubUrl;

    const appId = this.tokenManager?.getAppId();
    const botEmail = appId ? `${appId}+cloud-worker[bot]@users.noreply.github.com` : "agent@cloud-worker.bot";

    // A cold continuation must start from the reviewed tip, never a reset base.
    const cloneArgs = task.resumedAt ? `--single-branch --branch "${task.workingBranch}"` : `--depth 50 --branch "${branch}"`;
    const cloneResult = await sandbox.exec(
      `git clone ${cloneArgs} "${cloneUrl}" /tmp/repo_clone && cp -rn /tmp/repo_clone/. /workspace/ && rm -rf /tmp/repo_clone`,
      { timeoutMs: 120_000, env: gitAuth },
    );

    if (cloneResult.exitCode === 0) {
      await sandbox.exec(`git config user.name "cloud-worker[bot]"`, { cwd: "/workspace" });
      await sandbox.exec(`git config user.email "${botEmail}"`, { cwd: "/workspace" });
      if (githubToken && !gitAuth) {
        await sandbox.exec(`git remote set-url origin "${cloneUrl}"`, { cwd: "/workspace" });
      }
      if (task.resumedAt) {
        const head = await sandbox.exec("git rev-parse HEAD", { cwd: "/workspace" });
        if (head.exitCode !== 0 || head.stdout.trim() !== task.review?.pushedHead) {
          throw new Error("The branch changed since review. No edits were made.");
        }
        const fetch = await sandbox.exec(`git fetch origin "refs/heads/${branch}:refs/heads/${branch}"`, { cwd: "/workspace", env: gitAuth });
        if (fetch.exitCode !== 0) throw new Error("Could not restore the target branch.");
      } else if (baseCommit) {
        const checkout = await sandbox.exec(`git checkout "${baseCommit}"`, { cwd: "/workspace" });
        if (checkout.exitCode !== 0) throw new Error("Could not check out the requested base commit.");
      }
      return;
    }

    if (installationId || task.resumedAt || provider === "opencode" || provider === "antigravity" || provider === "grok-build") {
      throw new Error("Could not clone the connected GitHub repository.");
    }

    // Fallback for test environments or offline repos: ensure /workspace is a valid git repository
    const checkGit = await sandbox.exec("git rev-parse --is-inside-work-tree", { cwd: "/workspace" });
    if (checkGit.exitCode !== 0) {
      await sandbox.exec("git init -b main", { cwd: "/workspace" });
      await sandbox.exec(`git config user.name "cloud-worker[bot]"`, { cwd: "/workspace" });
      await sandbox.exec(`git config user.email "${botEmail}"`, { cwd: "/workspace" });
      await sandbox.exec("git commit --allow-empty -m 'Initial workspace commit'", { cwd: "/workspace" });
    }
  }

  private async updateStatus(taskId: string, status: TaskStatus, message?: string): Promise<void> {
    await this.repo.updateTask(taskId, { status });
    const event: StreamEvent = {
      type: "status",
      taskId,
      status,
      message,
      timestamp: Date.now(),
    };
    await this.emitAndLog(event);
  }

  private async emitAndLog(event: StreamEvent): Promise<void> {
    if (event.type === "status" || event.type === "done" || event.type === "error") {
      event.resumedAt ??= this.sessions.get(event.taskId)?.resumedAt;
    }
    await this.eventBus.publish(event);
    if ("taskId" in event && typeof event.taskId === "string") {
      await this.repo.saveLog(event.taskId, event).catch((err) => {
        console.error("[task-worker] Failed to save log event:", err);
      });
    }
  }
}
