import type { SandboxManager } from "./sandbox";
import { mcpEnvironment } from "./mcp";
import { AGY_DIR, AGY_RUNNER, ANTIGRAVITY_VERIFICATION_EXIT_CODE } from "./antigravity";
import type {
  AgentSessionConfig,
  AgentSessionResult,
  AgentProvider,
  AgentRunOptions,
  AgentSdkUsageSummary,
  CommandExecutionResult,
} from "./types";
import type {
  CodexRunnerLine,
  CodexSdkUsageSummary,
  ClaudeRunnerLine,
  ClaudeSdkUsageSummary,
} from "@cloud-worker/shared";
import {
  parseCodexRunnerLine,
  mapCodexSdkEvent,
  summarizeCodexUsage,
  parseClaudeRunnerLine,
  mapClaudeSdkEvent,
  summarizeClaudeResultUsage,
  StreamEventSchema,
} from "@cloud-worker/shared";
import { OPENCODE_DIR, OPENCODE_RUNNER, openCodeRuntimeModel } from "./opencode";
import { runGrokBuild } from "./grok-build";
import {
  ensureCodexSdkRunner,
  CODEX_RUNNER_SCRIPT,
  CODEX_THREAD_FILE,
} from "./codex-runner-setup";
import {
  ensureClaudeSdkRunner,
  CLAUDE_RUNNER_SCRIPT,
  CLAUDE_SDK_VERSION,
  CLAUDE_SESSION_FILE,
} from "./claude-runner-setup";

type CodexRunnerResultLine = Extract<CodexRunnerLine, { t: "result" }>;
type ClaudeRunnerResultLine = Extract<ClaudeRunnerLine, { t: "result" }>;

export class AgentSession {
  private codexSdkReady: boolean | null = null;
  private claudeSdkReady: boolean | null = null;

  private constructor(
    public readonly sandbox: SandboxManager,
    public readonly config: AgentSessionConfig,
  ) {}

  public static create(
    sandbox: SandboxManager,
    config: AgentSessionConfig = {},
  ): AgentSession {
    return new AgentSession(sandbox, config);
  }

  /**
   * Prepares credentials, ensures the harness is available, and executes the
   * agent prompt inside /workspace. Both Codex and Claude run through their
   * official in-VM SDK runners (structured events + real token usage) and fall
   * back to raw CLI execution when the SDK cannot be installed in the microVM.
   */
  public async run(prompt: string, runOptions?: AgentRunOptions): Promise<AgentSessionResult> {
    const provider: AgentProvider = this.config.provider ?? "codex";
    const cwd = this.config.cwd ?? "/workspace";
    const timeoutMs = this.config.timeoutMs ?? 600_000; // 10 minutes default
    const startTime = Date.now();
    const isContinue = !runOptions?.freshSandbox && (runOptions?.isContinue ?? this.config.isContinue ?? false);

    if (provider === "antigravity") return this.runAntigravity(prompt, { isContinue });
    if (this.config.provider === "grok-build") {
      const startCommit = await this.getCurrentCommit(cwd);
      const result = await runGrokBuild(this.sandbox, this.config, prompt, isContinue);
      const diff = result.exitCode === 0 && !this.config.signal?.aborted ? await this.captureFullDiff(cwd, startCommit) : "";
      return { ...result, diff, durationMs: Date.now() - startTime };
    }
    if (this.config.provider === "opencode") {
      return this.runOpenCode(prompt, isContinue, this.config.openCodeProxy.token);
    }

    // 1. Inject subscription authentication or API key
    await this.injectAuth(provider);

    // 2. Ensure a harness is available: SDK runner for codex/claude, global CLI otherwise
    const useCodexSdk = provider === "codex" ? await this.ensureCodexSdk() : false;
    const nativeClaude = "nativeLogin" in this.config;
    const useClaudeSdk = provider === "claude" && !nativeClaude ? await this.ensureClaudeSdk() : false;
    if (!useCodexSdk && !useClaudeSdk && !nativeClaude) {
      await this.ensureCli(provider);
    }

    // 3. Record baseline git commit & set up working branch if specified
    const startCommit = await this.getCurrentCommit(cwd);
    if (this.config.workingBranch) {
      await this.setupWorkingBranch(this.config.workingBranch, cwd);
    }

    // 4. Safely store prompt in /tmp to avoid polluting /workspace git status
    const promptId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const promptFilePath = `/tmp/.agent-prompt-${promptId}.txt`;
    const projectInstructions = provider === "claude"
      ? "Read and follow the repository's CLAUDE.md and AGENTS.md if present. "
      : "";
    const promptWithGuideline = `${prompt.trim()}\n\n---\nWorkflow note: ${projectInstructions}Leave branch pushes and PR creation to Cloud Worker. When your changes are complete, please write a single-line conventional commit message summarizing the changes (e.g. "feat(auth): add token refresh support") into /tmp/.pr_title`;
    await this.sandbox.writeFile(promptFilePath, promptWithGuideline);

    let execResult: { exitCode: number | null; stdout: string; stderr: string };
    let refreshedAuthJson: string | undefined;
    let codexResultLine: CodexRunnerResultLine | null = null;
    let claudeResultLine: ClaudeRunnerResultLine | null = null;

    // Handle abort signal if task cancellation is requested
    let abortListener: (() => void) | undefined;
    if (this.config.signal) {
      abortListener = () => {
        // When cancelled, kill any running processes in the VM
        this.sandbox.exec("pkill -9 -f 'codex|claude' || true").catch(() => {});
      };
      this.config.signal.addEventListener("abort", abortListener, { once: true });
    }

    try {
      let res: CommandExecutionResult;
      let cliFallbackUsed = false;
      // Raw Codex CLI diagnostics include full tool inputs and outputs.
      const hideCliTrace = provider === "codex" && Boolean(this.config.mcpServers?.length);
      const cliStderr = hideCliTrace ? undefined : this.config.onStderr;

      if (useCodexSdk) {
        // 5a. Run through the in-VM Codex SDK runner with structured event relay
        const sdk = this.buildCodexSdkCommand(promptFilePath, isContinue);
        const lineHandler = this.createCodexRunnerLineHandler();
        res = await this.sandbox.exec(sdk.command, {
          cwd,
          env: sdk.env,
          timeoutMs,
          onStdout: lineHandler.onStdout,
          onStderr: this.config.onStderr,
        });
        await lineHandler.flush();
        codexResultLine = lineHandler.result;

        // The runner could not use the SDK after all — fall back to the raw CLI
        if (codexResultLine?.code === 2) {
          console.warn("[agent-session] Codex SDK runner unavailable, falling back to raw CLI execution");
          await this.ensureCli(provider);
          const cli = this.buildRunCommand(provider, promptFilePath, false);
          res = await this.sandbox.exec(cli.command, {
            cwd,
            env: cli.env,
            timeoutMs,
            onStdout: this.config.onStdout,
            onStderr: cliStderr,
          });
          codexResultLine = null;
          cliFallbackUsed = true;
        }

        execResult = {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr:
            !cliFallbackUsed && codexResultLine?.error
              ? `${res.stderr}\n[codex-sdk] ${codexResultLine.error}`.trim()
              : cliFallbackUsed && hideCliTrace ? "" : res.stderr,
        };
      } else if (useClaudeSdk) {
        // 5b. Run through the in-VM Claude Agent SDK runner with structured event relay
        const sdk = this.buildClaudeSdkCommand(promptFilePath, isContinue);
        const lineHandler = this.createClaudeRunnerLineHandler();
        res = await this.sandbox.exec(sdk.command, {
          cwd,
          env: sdk.env,
          timeoutMs,
          onStdout: lineHandler.onStdout,
          onStderr: this.config.onStderr,
        });
        await lineHandler.flush();
        claudeResultLine = lineHandler.result;

        // The runner could not use the SDK after all — fall back to the raw CLI
        if (claudeResultLine?.code === 2) {
          console.warn("[agent-session] Claude Agent SDK runner unavailable, falling back to raw CLI execution");
          await this.ensureCli(provider);
          const cli = this.buildRunCommand(provider, promptFilePath, isContinue);
          res = await this.sandbox.exec(cli.command, {
            cwd,
            env: cli.env,
            timeoutMs,
            onStdout: this.config.onStdout,
            onStderr: this.config.onStderr,
          });
          claudeResultLine = null;
          cliFallbackUsed = true;
        }

        execResult = {
          exitCode: res.exitCode === 0 && !cliFallbackUsed ? claudeResultLine?.code ?? 1 : res.exitCode,
          stdout: res.stdout,
          stderr:
            cliFallbackUsed || (claudeResultLine && !claudeResultLine.error)
              ? res.stderr
              : `${res.stderr}\n[claude-sdk] ${claudeResultLine?.error ?? "Runner did not report a result."}`.trim(),
        };
      } else {
        // 5c. Raw CLI execution with stdout parsing (codex or claude fallback)
        const { command, env } = this.buildRunCommand(provider, promptFilePath, isContinue);

        res = await this.sandbox.exec(command, {
          cwd,
          env,
          timeoutMs,
          onStdout: this.config.onStdout,
          onStderr: cliStderr,
        });

        // Graceful fallback if resume failed because no previous session was found
        if (
          isContinue &&
          res.exitCode !== 0 &&
          (res.stderr.toLowerCase().includes("no session") ||
            res.stderr.toLowerCase().includes("could not find session") ||
            res.stderr.toLowerCase().includes("no previous"))
        ) {
          console.warn("[agent-session] Session resume failed, starting fresh session");
          const fresh = this.buildRunCommand(provider, promptFilePath, false);
          res = await this.sandbox.exec(fresh.command, {
            cwd,
            env: fresh.env,
            timeoutMs,
            onStdout: this.config.onStdout,
            onStderr: cliStderr,
          });
        }

        execResult = {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: hideCliTrace ? "" : res.stderr,
        };
      }
    } finally {
      // Clean up abort listener
      if (this.config.signal && abortListener) {
        this.config.signal.removeEventListener("abort", abortListener);
      }

      // Always clean up temporary prompt file
      try {
        await this.sandbox.exec(`rm -f "${promptFilePath}"`);
      } catch {
        // Ignore cleanup error
      }

      // Always capture refreshed auth credentials even if run failed or timed out
      if ((this.config.provider === undefined || this.config.provider === "codex") && this.config.authJson && !this.config.apiKey) {
        refreshedAuthJson = await this.captureRefreshedAuth();
      }
    }

    // 7. Capture complete git diff (including commits made by the agent)
    const diff = await this.captureFullDiff(cwd, startCommit);

    let sdkUsage: AgentSdkUsageSummary | undefined;
    if (codexResultLine && codexResultLine.usage) {
      sdkUsage = summarizeCodexUsage(codexResultLine.usage);
    } else if (claudeResultLine) {
      sdkUsage = summarizeClaudeResultUsage(
        claudeResultLine.usage,
        claudeResultLine.modelUsage,
        claudeResultLine.totalCostUsd,
      );
    }

    const finalMessage = codexResultLine?.final || claudeResultLine?.final;

    return {
      exitCode: execResult.exitCode,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      diff,
      durationMs: Date.now() - startTime,
      refreshedAuthJson,
      sdkUsage,
      finalMessage,
    };
  }

  private async runAntigravity(prompt: string, { isContinue = false }: AgentRunOptions = {}): Promise<AgentSessionResult> {
    const cwd = this.config.cwd ?? "/workspace";
    const startCommit = await this.getCurrentCommit(cwd);
    const promptPath = `${AGY_DIR}/prompt.txt`;
    let output = "";
    let finalMessage: string | undefined;
    let sdkUsage: AgentSdkUsageSummary | undefined;
    const taskId = this.config.taskId;
    const emitLine = async (line: string) => {
      if (!taskId || !line) return;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof entry !== "object" || entry === null) return;
      const event = StreamEventSchema.safeParse({ ...entry, taskId, timestamp: Date.now() });
      if (!event.success) return;
      if (event.data.type === "agent_message") finalMessage = event.data.message;
      if (event.data.type === "usage") {
        const { inputTokens, cachedInputTokens, outputTokens, totalTokens } = event.data;
        sdkUsage = { inputTokens, cachedInputTokens, outputTokens, totalTokens };
      }
      await this.config.onEvent?.([event.data]);
    };

    await this.sandbox.writeFile(promptPath, `${prompt.trim()}\n\nLeave commits to Cloud Worker.`);
    try {
      const result = await this.sandbox.exec(`node '${AGY_RUNNER}' run '${promptPath}' ${isContinue}`, {
        cwd,
        timeoutMs: this.config.timeoutMs ?? 600_000,
        onStdout: async (chunk) => {
          const lines = (output + chunk).split("\n");
          output = lines.pop() ?? "";
          for (const line of lines) await emitLine(line);
        },
      });
      await emitLine(output);
      return {
        ...result,
        stdout: finalMessage ?? "",
        stderr: result.exitCode === null ? "The Antigravity turn was interrupted or timed out." : result.stderr,
        diff: result.exitCode === 0 && !this.config.signal?.aborted ? await this.captureFullDiff(cwd, startCommit) : "",
        finalMessage,
        sdkUsage,
        needsAntigravityVerification: result.exitCode === ANTIGRAVITY_VERIFICATION_EXIT_CODE ? true : undefined,
      };
    } finally {
      await this.sandbox.sandbox.files.remove(promptPath).catch(() => {});
    }
  }

  private async runOpenCode(prompt: string, isContinue: boolean, token: string): Promise<AgentSessionResult> {
    const cwd = this.config.cwd ?? "/workspace";
    const startCommit = await this.getCurrentCommit(cwd);
    const promptPath = `${OPENCODE_DIR}/prompt.txt`;
    let output = "";
    let finalMessage: string | undefined;
    let sdkUsage: AgentSdkUsageSummary | undefined;
    const taskId = this.config.taskId;
    const emitLine = async (line: string) => {
      if (!line) return;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof entry !== "object" || entry === null) return;
      const event = StreamEventSchema.safeParse({ ...entry, taskId: taskId ?? this.sandbox.sandboxId, timestamp: Date.now() });
      if (!event.success) return;
      if (event.data.type === "agent_message") finalMessage = event.data.message;
      if (event.data.type === "usage") {
        const { inputTokens, cachedInputTokens, outputTokens, totalTokens } = event.data;
        sdkUsage = { inputTokens, cachedInputTokens, outputTokens, totalTokens };
      }
      if (taskId) await this.config.onEvent?.([event.data]);
    };

    await this.sandbox.writeFile(promptPath, `Leave commits, pushes and PR creation to Cloud Worker.\n\n${prompt.trim()}`);
    try {
      const command = `node '${OPENCODE_RUNNER}' '${promptPath}' ${isContinue} '${openCodeRuntimeModel(this.config.model)}'`;
      const result = await this.sandbox.exec(command, {
        env: { CLOUD_WORKER_OPENCODE_TOKEN: token, ...mcpEnvironment(this.config.mcpServers) },
        cwd,
        timeoutMs: this.config.timeoutMs ?? 600_000,
        onStdout: async (chunk) => {
          const lines = (output + chunk).split("\n");
          output = lines.pop() ?? "";
          for (const line of lines) await emitLine(line);
        },
      });
      await emitLine(output);
      return {
        ...result,
        stdout: finalMessage ?? "",
        stderr: result.exitCode === null ? "The OpenCode turn was interrupted or timed out." : result.stderr,
        diff: result.exitCode === 0 && !this.config.signal?.aborted ? await this.captureFullDiff(cwd, startCommit) : "",
        finalMessage,
        sdkUsage,
      };
    } finally {
      await this.sandbox.sandbox.files.remove(promptPath).catch(() => {});
    }
  }

  private async ensureCodexSdk(): Promise<boolean> {
    if (this.codexSdkReady === null) {
      this.codexSdkReady = await ensureCodexSdkRunner(this.sandbox).catch((err) => {
        console.warn("[agent-session] Codex SDK runner setup failed:", err);
        return false;
      });
    }
    return this.codexSdkReady;
  }

  private async ensureClaudeSdk(): Promise<boolean> {
    if (this.claudeSdkReady === null) {
      this.claudeSdkReady = await ensureClaudeSdkRunner(this.sandbox).catch((err) => {
        console.warn("[agent-session] Claude Agent SDK runner setup failed:", err);
        return false;
      });
    }
    return this.claudeSdkReady;
  }

  /**
   * Streams the Codex SDK runner's stdout line by line: CW1 protocol lines are
   * decoded into structured StreamEvents, while anything else is forwarded to stdout.
   */
  private createCodexRunnerLineHandler() {
    let buffer = "";
    let result: CodexRunnerResultLine | null = null;

    const handleLine = async (line: string): Promise<boolean> => {
      const parsed = parseCodexRunnerLine(line);
      if (!parsed) {
        return false;
      }
      if (parsed.t === "ev") {
        if (this.config.taskId && this.config.onEvent) {
          const events = mapCodexSdkEvent(parsed.e, this.config.taskId);
          if (events.length > 0) {
            await this.config.onEvent(events);
          }
        }
      } else if (parsed.t === "result") {
        result = parsed;
      }
      return true;
    };

    return {
      get result(): CodexRunnerResultLine | null {
        return result;
      },
      onStdout: async (chunk: string) => {
        buffer += chunk;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          const handled = await handleLine(line);
          if (!handled && this.config.onStdout) {
            await this.config.onStdout(`${line}\n`);
          }
          newlineIndex = buffer.indexOf("\n");
        }
      },
      flush: async () => {
        if (buffer) {
          const remainder = buffer;
          buffer = "";
          const handled = await handleLine(remainder);
          if (!handled && this.config.onStdout) {
            await this.config.onStdout(remainder);
          }
        }
      },
    };
  }

  /**
   * Streams the Claude Agent SDK runner's stdout line by line: CW1 protocol lines
   * are decoded into structured StreamEvents, while anything else is forwarded to stdout.
   */
  private createClaudeRunnerLineHandler() {
    let buffer = "";
    let result: ClaudeRunnerResultLine | null = null;

    const handleLine = async (line: string): Promise<boolean> => {
      const parsed = parseClaudeRunnerLine(line);
      if (!parsed) {
        return false;
      }
      if (parsed.t === "ev") {
        if (this.config.taskId && this.config.onEvent) {
          const events = mapClaudeSdkEvent(parsed.e, this.config.taskId);
          if (events.length > 0) {
            await this.config.onEvent(events);
          }
        }
      } else if (parsed.t === "result") {
        result = parsed;
      }
      return true;
    };

    return {
      get result(): ClaudeRunnerResultLine | null {
        return result;
      },
      onStdout: async (chunk: string) => {
        buffer += chunk;
        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          const handled = await handleLine(line);
          if (!handled && this.config.onStdout) {
            await this.config.onStdout(`${line}\n`);
          }
          newlineIndex = buffer.indexOf("\n");
        }
      },
      flush: async () => {
        if (buffer) {
          const remainder = buffer;
          buffer = "";
          const handled = await handleLine(remainder);
          if (!handled && this.config.onStdout) {
            await this.config.onStdout(remainder);
          }
        }
      },
    };
  }

  private buildCodexSdkCommand(
    promptFilePath: string,
    isContinue: boolean,
  ): { command: string; env: Record<string, string> } {
    const env: Record<string, string> = {
      CI: "1",
      NON_INTERACTIVE: "1",
      CW_PROMPT_FILE: promptFilePath,
      CW_THREAD_FILE: CODEX_THREAD_FILE,
      CW_CONTINUE: isContinue ? "1" : "0",
      CW_CWD: this.config.cwd ?? "/workspace",
      CODEX_HOME: "/home/user/.codex",
      ...mcpEnvironment(this.config.mcpServers),
      HOME: "/home/user",
    };

    if ((this.config.provider === undefined || this.config.provider === "codex") && this.config.apiKey) {
      env.OPENAI_API_KEY = this.config.apiKey;
    }
    if (this.config.model && this.config.model !== "codex") {
      env.CW_MODEL = this.config.model;
    }
    if (
      this.config.reasoningEffort === "low" ||
      this.config.reasoningEffort === "medium" ||
      this.config.reasoningEffort === "high"
    ) {
      env.CW_EFFORT = this.config.reasoningEffort;
    }
    if (this.config.githubToken) {
      env.GITHUB_TOKEN = this.config.githubToken;
      env.GH_TOKEN = this.config.githubToken;
    }

    return {
      command: `node "${CODEX_RUNNER_SCRIPT}"`,
      env,
    };
  }

  private buildClaudeSdkCommand(
    promptFilePath: string,
    isContinue: boolean,
  ): { command: string; env: Record<string, string> } {
    const env: Record<string, string> = {
      CI: "1",
      NON_INTERACTIVE: "1",
      CW_PROMPT_FILE: promptFilePath,
      CW_SESSION_FILE: CLAUDE_SESSION_FILE,
      CW_CONTINUE: isContinue ? "1" : "0",
      CW_CWD: this.config.cwd ?? "/workspace",
      CW_SDK_VERSION: CLAUDE_SDK_VERSION,
      CW_PERSONAL_SKILLS: this.config.hasPersonalSkills ? "1" : "0",
      ...mcpEnvironment(this.config.mcpServers),
      ...this.buildClaudeEnvironment(),
    };

    return {
      command: `node "${CLAUDE_RUNNER_SCRIPT}"`,
      env,
    };
  }

  private buildClaudeEnvironment(): Record<string, string> {
    if (this.config.provider !== "claude") throw new Error("Claude proxy connection required.");
    if ("nativeLogin" in this.config) {
      return { HOME: "/home/user", CW_MODEL: this.config.model ?? "sonnet" };
    }
    const env: Record<string, string> = {
      HOME: "/home/user",
      ANTHROPIC_BASE_URL: this.config.claudeProxy.baseUrl,
      ANTHROPIC_AUTH_TOKEN: this.config.claudeProxy.token,
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };

    // Keep background calls on the selected OpenCode model and plan.
    const aliasModel = this.config.claudeProxy.aliasModel;
    if (aliasModel) {
      env.ANTHROPIC_DEFAULT_OPUS_MODEL = aliasModel;
      env.ANTHROPIC_DEFAULT_SONNET_MODEL = aliasModel;
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = aliasModel;
    }

    if (this.config.model && this.config.model !== "claude" && this.config.model !== "codex") {
      env.CW_MODEL = this.config.model;
    }

    if (
      this.config.reasoningEffort === "low" ||
      this.config.reasoningEffort === "medium" ||
      this.config.reasoningEffort === "high"
    ) {
      env.CW_EFFORT = this.config.reasoningEffort;
    }

    if (this.config.githubToken) {
      env.GITHUB_TOKEN = this.config.githubToken;
      env.GH_TOKEN = this.config.githubToken;
    }

    return env;
  }

  private async injectAuth(provider: AgentProvider): Promise<void> {
    if ((this.config.provider === undefined || this.config.provider === "codex") && provider === "codex") {
      // The CLI requires CODEX_HOME to exist even with API-key authentication.
      await this.sandbox.exec("mkdir -p /home/user/.codex");
      if (this.config.authJson) {
        const trimmed = this.config.authJson.trim();
        const content = trimmed.startsWith("{")
          ? trimmed
          : JSON.stringify({ token: trimmed, created_at: Date.now() }, null, 2);

        // Inject to /home/user/.codex/auth.json (primary for non-root E2B microVM environment)
        await this.sandbox.writeFile("/home/user/.codex/auth.json", content);
        await this.sandbox.exec("chmod 700 /home/user/.codex && chmod 600 /home/user/.codex/auth.json");

        // Also inject to /root/.codex/auth.json if writable
        try {
          await this.sandbox.exec("mkdir -p /root/.codex");
          await this.sandbox.writeFile("/root/.codex/auth.json", content);
          await this.sandbox.exec("chmod 600 /root/.codex/auth.json");
        } catch {
          // Ignore if running as non-root user
        }
      }
    }
  }

  private async ensureCli(provider: AgentProvider): Promise<void> {
    const binary = provider === "codex" ? "codex" : "claude";
    const check = await this.sandbox.exec(`which ${binary}`);

    if (check.exitCode === 0) {
      return;
    }

    // Install CLI globally inside the microVM
    const pkg = provider === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
    const install = await this.sandbox.exec(`npm install -g ${pkg}`, {
      timeoutMs: 180_000,
    });

    if (install.exitCode !== 0) {
      throw new Error(`Failed to install ${pkg} inside microVM: ${install.stderr}`);
    }
  }

  private async getCurrentCommit(cwd: string): Promise<string | undefined> {
    const check = await this.sandbox.exec("git rev-parse HEAD", { cwd });
    return check.exitCode === 0 && check.stdout.trim() ? check.stdout.trim() : undefined;
  }

  private async setupWorkingBranch(branch: string, cwd: string): Promise<void> {
    if (!/^[a-zA-Z0-9._\-/]+$/.test(branch)) {
      throw new Error(`Invalid working branch name: "${branch}"`);
    }

    const checkGit = await this.sandbox.exec("git rev-parse --is-inside-work-tree", { cwd });
    if (checkGit.exitCode === 0) {
      const current = await this.sandbox.exec("git rev-parse --abbrev-ref HEAD", { cwd });
      if (current.stdout.trim() !== branch) {
        await this.sandbox.exec(`git checkout -B "${branch}"`, { cwd });
      }
    }
  }

  private buildRunCommand(
    provider: AgentProvider,
    promptFilePath: string,
    isContinue = false,
  ): { command: string; env: Record<string, string> } {
    const env: Record<string, string> = {
      CI: "1",
      NON_INTERACTIVE: "1",
    };

    if (provider === "codex") {
      env.CODEX_HOME = "/home/user/.codex";
      env.HOME = "/home/user";
    }

    if ((this.config.provider === undefined || this.config.provider === "codex") && provider === "codex" && this.config.apiKey) {
      env.OPENAI_API_KEY = this.config.apiKey;
    }

    if (this.config.githubToken) {
      env.GITHUB_TOKEN = this.config.githubToken;
      env.GH_TOKEN = this.config.githubToken;
    }

    if (provider === "codex") {
      // Non-interactive codex execution skipping confirmation prompts in the microVM
      const flags: string[] = ["--dangerously-bypass-approvals-and-sandbox"];
      for (const { name, url } of this.config.mcpServers ?? []) {
        // Keep connection values out of shell syntax and preserve the user's CODEX_HOME.
        const key = "CW_MCP_" + flags.length;
        env[key] = `mcp_servers.${name}.url=${JSON.stringify(url)}`;
        flags.push(`-c "$${key}"`);
      }

      if (this.config.model && this.config.model !== "codex" && this.config.model !== "claude") {
        flags.push(`-m "${this.config.model}"`);
      }

      if (this.config.reasoningEffort && this.config.reasoningEffort !== "none") {
        flags.push(`-c 'model_reasoning_effort="${this.config.reasoningEffort}"'`);
      }

      const subCmd = isContinue ? "exec resume --last" : "exec";
      return {
        command: `codex ${subCmd} ${flags.join(" ")} -- "$(cat "${promptFilePath}")"`,
        env,
      };
    } else {
      Object.assign(env, this.buildClaudeEnvironment());
      Object.assign(env, mcpEnvironment(this.config.mcpServers));
      const flags = [
        "--dangerously-skip-permissions",
        this.config.hasPersonalSkills ? "--setting-sources user" : "--setting-sources ''",
        "--strict-mcp-config",
        `--settings '{"disableAllHooks":true}'`,
      ];
      if (env.CW_MCP_CONFIG) flags.push('--mcp-config "$CW_MCP_CONFIG"');
      if (env.CW_MODEL) flags.push('--model "$CW_MODEL"');
      if (env.CW_EFFORT) flags.push('--effort "$CW_EFFORT"');

      if (isContinue) flags.push("--continue");
      return {
        command: `${"nativeLogin" in this.config ? "/home/user/.local/bin/claude" : "claude"} --print ${flags.join(" ")} < "${promptFilePath}"`,
        env,
      };
    }
  }

  private async captureFullDiff(cwd: string, startCommit?: string): Promise<string> {
    const checkGit = await this.sandbox.exec("git rev-parse --is-inside-work-tree", { cwd });
    if (checkGit.exitCode !== 0) {
      return "";
    }

    // 1. If baseBranch is specified, diff directly against it
    if (this.config.baseBranch && /^[a-zA-Z0-9._\-/]+$/.test(this.config.baseBranch)) {
      const branchDiff = await this.sandbox.exec(`git diff "${this.config.baseBranch}...HEAD"`, { cwd });
      if (branchDiff.exitCode === 0 && branchDiff.stdout.trim()) {
        return branchDiff.stdout;
      }
    }

    // 2. If we recorded a startCommit and new commits were created, diff from startCommit to HEAD
    const currentCommit = await this.getCurrentCommit(cwd);
    if (startCommit && currentCommit && startCommit !== currentCommit) {
      const commitDiff = await this.sandbox.exec(`git diff "${startCommit}..HEAD"`, { cwd });
      const workingDiff = await this.sandbox.exec("git diff HEAD", { cwd });
      return [commitDiff.stdout, workingDiff.stdout].filter(Boolean).join("\n");
    }

    // 3. Otherwise diff uncommitted changes (both staged and unstaged)
    const headDiff = await this.sandbox.exec("git diff HEAD", { cwd });
    if (headDiff.exitCode === 0 && headDiff.stdout.trim()) {
      return headDiff.stdout;
    }

    return (await this.sandbox.gitDiff()).trim();
  }

  private async captureRefreshedAuth(): Promise<string | undefined> {
    const candidatePaths = ["/home/user/.codex/auth.json", "/root/.codex/auth.json"];
    for (const authPath of candidatePaths) {
      try {
        const content = await this.sandbox.readFile(authPath);
        if (content.trim()) {
          return content;
        }
      } catch {
        // Try next candidate path
      }
    }
    return undefined;
  }
}
