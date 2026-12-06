import { canWriteRepository } from "../github/token-manager.ts";
import type { TaskRepository, TaskRecord } from "../db/repository.ts";
import type { EventBus } from "../events/event-bus.ts";
import type { StreamEvent, TaskStatus, TokenUsage, AgentToolName, SampleHarness } from "@cloud-worker/shared";
import { ClaudeApiKeySchema, isSampleRepo, resolveClaudeModel } from "@cloud-worker/shared";
import { SandboxManager, AgentSession, CLAUDE_SANDBOX_TEMPLATE, initWorkspace, prepareAntigravity, prepareOpenCode, signInToAntigravity, type AgentAuthentication, type AgentProvider } from "@cloud-worker/sandbox";
import type { ClaudeInferenceProxy } from "../auth/claude-inference-proxy.ts";
import { initializeSampleWorkspace } from "./sample-workspace.ts";
import {
  createPullRequest,
  formatPullRequestBody,
  generatePullRequestMetadata,
  type GitHubTokenManager,
} from "../github/index.ts";

type TaskCredentials =
  | { provider: "codex"; authJson?: string; apiKey?: string }
  | { provider: "claude"; apiKey: string };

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
    private readonly openCodeTemplate?: string,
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
    if (this.activeControllers.has(taskId)) {
      let queue = this.pendingPrompts.get(taskId);
      if (!queue) {
        queue = [];
        this.pendingPrompts.set(taskId, queue);
      }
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

  public finishSession(taskId: string): boolean {
    const resolver = this.promptResolvers.get(taskId);
    if (resolver) {
      const timer = this.idleTimers.get(taskId);
      if (timer) {
        clearTimeout(timer);
        this.idleTimers.delete(taskId);
      }
      this.promptResolvers.delete(taskId);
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

  public async processTask(taskId: string): Promise<void> {
    const task = await this.repo.getTask(taskId);
    if (!task) {
      console.error(`[task-worker] Task ${taskId} not found`);
      return;
    }

    if (task.status === "cancelled" || task.status === "completed") {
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
        status: "failed",
        message: interruptMsg,
        timestamp: Date.now(),
      });
      await this.emitAndLog({
        type: "error",
        taskId,
        message: interruptMsg,
        timestamp: Date.now(),
      });
      return;
    }

    const controller = new AbortController();
    this.activeControllers.set(taskId, controller);
    this.sessionStartTimes.set(taskId, Date.now());
    this.pendingPrompts.set(taskId, []);

    let isTimedOut = false;
    const timeoutHandle = setTimeout(() => {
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
    }, this.maxSessionDurationMs);

    let sandbox: SandboxManager | undefined;

    try {
      // 1. Mark task as provisioning
      await this.updateStatus(taskId, "provisioning", "Allocating Firecracker microVM");

      // 2. Determine agent provider and credentials
      const provider = task.harness ?? this.resolveProvider(task.model);
      const isSampleHarness = provider === "antigravity" || provider === "opencode";
      if (isSampleHarness !== isSampleRepo(task.repo)) {
        throw new Error("Choose OpenCode or Google Antigravity for the Cloud Worker sample repository.");
      }
      const credentials: TaskCredentials | { provider: SampleHarness } | null =
        isSampleHarness ? { provider } : await this.resolveCredentials(provider, task.userId);
      if (!credentials) {
        const errorMsg = provider === "claude"
          ? "Claude requires a Claude Console API key. Add it in Settings."
          : "Please connect your ChatGPT account or add an OpenAI API key in Settings.";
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
      const authentication = credentials.provider === "claude"
        ? { ...credentials, proxy: this.requireClaudeProxy() }
        : credentials;

      // 3. Provision isolated microVM
      const e2bApiKey = this.e2bApiKey || process.env.E2B_API_KEY;
      const taskSandbox = await SandboxManager.create({
        apiKey: e2bApiKey,
        template: provider === "claude" ? CLAUDE_SANDBOX_TEMPLATE : provider === "opencode" ? this.openCodeTemplate : undefined,
        allowPublicTraffic: provider === "claude" ? false : undefined,
        timeoutMs: isSampleHarness ? this.maxSessionDurationMs : this.maxTaskDurationMs,
      });
      sandbox = taskSandbox;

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
      if (provider !== "opencode") {
        await this.updateStatus(taskId, "cloning", "Preparing workspace and git environment");
      }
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
        if ((await this.repo.getTask(taskId))?.status === "cancelled") return;
        await this.updateStatus(taskId, "cloning", "Preparing the sample repository");
      } else if (provider === "opencode") {
        await prepareOpenCode(sandbox);
      }
      if (isSampleHarness) {
        controller.signal.throwIfAborted();
        await initializeSampleWorkspace(sandbox);
      } else {
        await this.setupRepository(sandbox, task);
      }

      // 5. Switch to working branch
      const currentBranch = await sandbox.exec("git rev-parse --abbrev-ref HEAD", { cwd: "/workspace" });
      if (currentBranch.stdout.trim() !== task.workingBranch) {
        const checkout = await sandbox.exec(`git checkout -B "${task.workingBranch}"`, { cwd: "/workspace" });
        if (isSampleHarness && checkout.exitCode !== 0) throw new Error("Could not create the sample working branch.");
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

      // 6. Start agent execution loop (multi-turn follow-up loop)
      const initialHead = await sandbox.exec("git rev-parse --verify HEAD", { cwd: "/workspace" });
      const initialCommit = initialHead.stdout.trim();
      const recoveryBase = initialHead.exitCode === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(initialCommit)
        ? initialCommit
        : "HEAD";
      let turn = 1;
      let currentPrompt = task.prompt;
      let retryingVerification = false;
      let pullRequestUrl: string | undefined = task.pullRequestUrl;
      let lastFinalMessage: string | undefined;
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalCostUsd = 0;

      while (!controller.signal.aborted) {
        // Enforce 55-minute session ceiling to guard against the 1-hour E2B microVM hard limit
        const sessionStart = this.sessionStartTimes.get(taskId) || Date.now();
        const sessionElapsed = Date.now() - sessionStart;
        const remainingSessionMs = this.maxSessionDurationMs - sessionElapsed;
        if (remainingSessionMs <= 60_000) {
          if (retryingVerification) throw new Error("The sandbox expired before Antigravity could retry the turn. Start a new task.");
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
          retryingVerification ? "Retrying the Antigravity turn" :
            turn === 1 ? `Running ${provider} agent harness` : `Running follow-up turn ${turn}`,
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

        const isContinue = turn > 1 || retryingVerification;
        const runAgent = (agentAuth: AgentAuthentication) => AgentSession.create(taskSandbox, {
          ...agentAuth,
          model: provider === "claude" ? resolveClaudeModel(task.model) : task.model,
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
        }).run(currentPrompt, { isContinue });

        const result = authentication.provider === "claude"
          ? await authentication.proxy.withTurn(authentication.apiKey, remainingSessionMs, controller.signal, (connection) =>
              runAgent({ provider: "claude", claudeProxy: connection }),
            )
          : await runAgent(authentication);
        await stdoutParser.end().catch(() => {});
        if (provider === "antigravity" && result.needsAntigravityVerification) {
          if ((await this.repo.getTask(taskId))?.status === "cancelled") return;
          const timeLeftMs = this.maxSessionDurationMs - (Date.now() - sessionStart) - 60_000;
          const waitMs = Math.min(this.idleTimeoutMs, this.maxTaskDurationMs, timeLeftMs);
          retryingVerification = await this.waitForAntigravityVerification(taskId, waitMs, controller.signal);
          if (!retryingVerification) throw new Error("Google verification timed out. Start a new Antigravity task after verifying your account.");
          continue;
        }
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

        // Accumulate token usage. In-VM SDK runs (Codex and Claude) report real counts per turn;
        // CLI fallback runs keep the stdout-based estimate.
        const turnUsage: TokenUsage = result.sdkUsage ?? estimateTokenUsage(result.stdout, result.stderr, currentPrompt);
        totalInputTokens += turnUsage.inputTokens;
        totalOutputTokens += turnUsage.outputTokens;
        totalCostUsd = Math.round((totalCostUsd + (turnUsage.estimatedCostUsd ?? 0)) * 10000) / 10000;
        const cumulativeUsage: TokenUsage = {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          totalTokens: totalInputTokens + totalOutputTokens,
          estimatedCostUsd: totalCostUsd,
        };

        if (controller.signal.aborted) {
          if (isTimedOut) {
            await this.updateStatus(taskId, "failed", `Task timed out after ${Math.round(this.maxSessionDurationMs / 1000)}s`);
          } else {
            await this.updateStatus(taskId, "cancelled", "Task cancelled by user");
          }
          return;
        }

        if (isSampleHarness && (await this.repo.getTask(taskId))?.status === "cancelled") return;

        if (result.exitCode === 0) {
          const baseBranch = task.repo.branch || "main";

          // Stage all changes (including newly created/untracked files)
          await sandbox.exec("git add -A", { cwd: "/workspace" });

          // Commit staged changes if any exist
          const stagedCheck = await sandbox.exec("git diff --cached --quiet", { cwd: "/workspace" });
          if (stagedCheck.exitCode !== 0) {
            const prMeta = await generatePullRequestMetadata({
              sandbox,
              prompt: currentPrompt,
              baseBranch,
              workingBranch: task.workingBranch,
              finalDiff: result.diff,
            });
            const commitMsgBase64 = Buffer.from(prMeta.commitMessage).toString("base64");
            const commitResult = await sandbox.exec(
              `echo "${commitMsgBase64}" | base64 -d | git commit -F -`,
              { cwd: "/workspace" },
            );
            if (commitResult.exitCode !== 0) {
              const safeMsg = (prMeta.title || "update from agent").replace(/["$`\\]/g, "");
              const fallbackCommit = await sandbox.exec(`git commit -m "${safeMsg}"`, { cwd: "/workspace" });
              if (fallbackCommit.exitCode !== 0) {
                const workingDiff = await sandbox.exec(`git diff "${baseBranch}" -- || git diff "${recoveryBase}" --`, { cwd: "/workspace" });
                if (workingDiff.exitCode === 0) {
                  await this.repo.updateTask(taskId, { diff: workingDiff.stdout, tokenUsage: cumulativeUsage });
                  await this.emitAndLog({ type: "diff", taskId, diff: workingDiff.stdout, timestamp: Date.now() });
                }
                throw new Error("Could not commit the agent's changes.");
              }
            }
          }

          // Capture cumulative diff against base branch
          let finalDiff: string | undefined;
          const branchDiffResult = await sandbox.exec(`git diff "${baseBranch}...HEAD"`, { cwd: "/workspace" });
          if (branchDiffResult.exitCode === 0) {
            finalDiff = branchDiffResult.stdout;
          } else {
            const headDiffResult = await sandbox.exec("git diff HEAD~1", { cwd: "/workspace" });
            if (headDiffResult.exitCode === 0 && headDiffResult.stdout.trim().length > 0) {
              finalDiff = headDiffResult.stdout;
            } else if (result.diff && result.diff.trim().length > 0) {
              finalDiff = result.diff;
            }
          }

          const revCountResult = await sandbox.exec(`git rev-list --count "${baseBranch}..HEAD"`, { cwd: "/workspace" });
          const newCommitsCount = parseInt(revCountResult.stdout.trim(), 10) || 0;

          if (finalDiff !== undefined) {
            await this.repo.updateTask(taskId, { diff: finalDiff, tokenUsage: cumulativeUsage });
            await this.emitAndLog({
              type: "diff",
              taskId,
              diff: finalDiff,
              timestamp: Date.now(),
            });
          }

          // Push working branch and open/update pull request if authenticated
          const hasDiff = Boolean((finalDiff && finalDiff.trim().length > 0) || newCommitsCount > 0);

          if (task.repo.installationId && this.tokenManager?.isConfigured() && hasDiff) {
            try {
              const pushToken = await this.repositoryToken(task, task.repo.installationId);
              const freshPushUrl = `https://x-access-token:${pushToken}@github.com/${task.repo.owner}/${task.repo.repo}.git`;
              await sandbox.exec(`git remote set-url origin "${freshPushUrl}"`, { cwd: "/workspace" });

              await this.emitAndLog({
                type: "status",
                taskId,
                status: "running",
                message: `Pushing branch ${task.workingBranch} (turn ${turn}) to GitHub`,
                timestamp: Date.now(),
              });

              const pushResult = await sandbox.exec(
                `git push -u origin "${task.workingBranch}"`,
                { cwd: "/workspace", timeoutMs: 60_000 },
              );

              if (pushResult.exitCode === 0 || pushResult.stderr.includes("Everything up-to-date")) {
                if (!pullRequestUrl) {
                  const prMeta = await generatePullRequestMetadata({
                    sandbox,
                    prompt: task.prompt,
                    baseBranch,
                    workingBranch: task.workingBranch,
                    finalDiff,
                  });
                  const pr = await createPullRequest({
                    installationId: task.repo.installationId,
                    owner: task.repo.owner,
                    repo: task.repo.repo,
                    branch: task.workingBranch,
                    baseBranch,
                    title: prMeta.title,
                    body: formatPullRequestBody({
                      taskId: task.id,
                      prompt: task.prompt,
                      model: task.model,
                      workingBranch: task.workingBranch,
                      baseBranch,
                      title: prMeta.title,
                      diffSummary: finalDiff,
                      diffStat: prMeta.diffStat,
                      changedFiles: prMeta.changedFiles,
                    }),
                    tokenManager: this.tokenManager,
                  });
                  pullRequestUrl = pr.pullRequestUrl;
                  await this.repo.updateTask(taskId, { pullRequestUrl });
                  await this.emitAndLog({
                    type: "status",
                    taskId,
                    status: "running",
                    message: `Opened Pull Request: ${pr.pullRequestUrl}`,
                    pullRequestUrl,
                    timestamp: Date.now(),
                  });
                } else {
                  await this.emitAndLog({
                    type: "status",
                    taskId,
                    status: "running",
                    message: `Updated Pull Request with turn ${turn} changes: ${pullRequestUrl}`,
                    timestamp: Date.now(),
                  });
                }
              } else {
                console.warn(`[task-worker] Branch push exited with code ${pushResult.exitCode}: ${pushResult.stderr}`);
              }
            } catch (prErr) {
              console.warn(`[task-worker] Push or PR creation failed for ${taskId}:`, prErr);
            }
          }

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
          pullRequestUrl,
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCostUsd,
          },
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
          tokenUsage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens: totalInputTokens + totalOutputTokens,
            estimatedCostUsd: totalCostUsd,
          },
          timestamp: Date.now(),
        });
      }
    } catch (err) {
      if (isSampleRepo(task.repo) && (await this.repo.getTask(taskId))?.status === "cancelled") return;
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


  private resolveProvider(model: string): AgentProvider {
    const lower = model.toLowerCase();
    if (lower.includes("claude") || lower.includes("anthropic")) {
      return "claude";
    }
    // Default to OpenAI Codex
    return "codex";
  }

  private requireClaudeProxy(): ClaudeInferenceProxy {
    if (!this.claudeProxy) {
      throw new Error("Claude requires an HTTPS control-plane URL reachable from E2B. Configure CLAUDE_PROXY_URL or an HTTPS APP_URL.");
    }
    return this.claudeProxy;
  }

  private async resolveCredentials(
    provider: AgentProvider,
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

    if (provider === "claude") {
      const apiKey = ClaudeApiKeySchema.safeParse(userRecord.authJson);
      return userRecord.authMode === "api_key" && apiKey.success ? { provider, apiKey: apiKey.data } : null;
    }
    if (userRecord.authMode === "api_key") {
      return { provider, apiKey: userRecord.authJson };
    }
    return { provider, authJson: userRecord.authJson };
  }

  private async repositoryToken(task: TaskRecord, installationId: number): Promise<string> {
    const user = task.userId ? await this.repo.getUser(task.userId) : null;
    if (!user || !this.tokenManager?.isConfigured()) throw new Error("GitHub authorization required");
    const { owner, repo } = task.repo;
    const { data } = await this.tokenManager.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo });
    if (data.id !== installationId) throw new Error("Repository installation changed");
    const client = await this.tokenManager.getInstallationOctokit(installationId);
    if (!await canWriteRepository(client, owner, repo, user)) throw new Error("Repository write access required");
    return this.tokenManager.getInstallationToken(installationId, repo);
  }

  private async setupRepository(sandbox: SandboxManager, task: TaskRecord): Promise<void> {
    const { owner, repo, branch, baseCommit, installationId } = task.repo;

    const githubToken = installationId
      ? await this.repositoryToken(task, installationId)
      : undefined;

    const cloneUrl = githubToken
      ? `https://x-access-token:${githubToken}@github.com/${owner}/${repo}.git`
      : `https://github.com/${owner}/${repo}.git`;

    const appId = this.tokenManager?.getAppId();
    const botEmail = appId ? `${appId}+cloud-worker[bot]@users.noreply.github.com` : "agent@cloud-worker.bot";

    // Attempt to clone the remote repository into /workspace
    const cloneResult = await sandbox.exec(
      `git clone --depth 50 --branch "${branch}" "${cloneUrl}" /tmp/repo_clone && cp -rn /tmp/repo_clone/. /workspace/ && rm -rf /tmp/repo_clone`,
      { timeoutMs: 120_000 },
    );

    if (cloneResult.exitCode === 0) {
      await sandbox.exec(`git config user.name "cloud-worker[bot]"`, { cwd: "/workspace" });
      await sandbox.exec(`git config user.email "${botEmail}"`, { cwd: "/workspace" });
      if (githubToken) {
        await sandbox.exec(`git remote set-url origin "${cloneUrl}"`, { cwd: "/workspace" });
      }
      if (baseCommit) {
        await sandbox.exec(`git checkout "${baseCommit}"`, { cwd: "/workspace" });
      }
      return;
    }

    // Fallback for test environments or offline repos: ensure /workspace is a valid git repository
    const checkGit = await sandbox.exec("git rev-parse --is-inside-work-tree", { cwd: "/workspace" });
    if (checkGit.exitCode !== 0) {
      await sandbox.exec("git init -b main", { cwd: "/workspace" });
      await sandbox.exec(`git config user.name "cloud-worker[bot]"`, { cwd: "/workspace" });
      await sandbox.exec(`git config user.email "${botEmail}"`, { cwd: "/workspace" });
      await sandbox.exec("git commit --allow-empty -m 'Initial workspace commit'", { cwd: "/workspace" });
      if (githubToken) {
        await sandbox.exec(`git remote add origin "${cloneUrl}"`, { cwd: "/workspace" });
      }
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
    await this.eventBus.publish(event);
    if ("taskId" in event && typeof event.taskId === "string") {
      await this.repo.saveLog(event.taskId, event).catch((err) => {
        console.error("[task-worker] Failed to save log event:", err);
      });
    }
  }
}
