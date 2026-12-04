import { existsSync, readFileSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import type { TaskRepository } from "../db/repository.ts";
import type { AgentProvider } from "@cloud-worker/sandbox";
import type { ModelOption, ReasoningEffort } from "@cloud-worker/shared";

export interface ProviderAuthFlow {
  id: string;
  provider: AgentProvider;
  userId: string;
  phase: "starting" | "waiting_for_user" | "verifying" | "succeeded" | "failed" | "cancelled";
  authorizationUrl?: string;
  userCode?: string;
  message?: string;
  error?: string;
  createdAt: number;
  expiresAt: number;
}

interface ActiveFlowEntry {
  flow: ProviderAuthFlow;
  process?: ChildProcess;
  tempDir?: string;
}

class ProviderAuthRelay {
  private activeFlows = new Map<string, ActiveFlowEntry>();

  /**
   * Reads available models dynamically from local Codex CLI cache if present on the host.
   */
  public getAvailableCodexModels(): ModelOption[] {
    const cachePath = join(homedir(), ".codex", "models_cache.json");
    if (!existsSync(cachePath)) {
      return [];
    }

    try {
      const raw = readFileSync(cachePath, "utf8");
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.models)) {
        return [];
      }

      const listable = data.models.filter(
        (m: { visibility?: string }) => m.visibility !== "hide"
      );

      return listable.map(
        (m: {
          slug: string;
          display_name: string;
          description?: string;
          supported_reasoning_levels?: Array<{ effort: string }>;
          default_reasoning_level?: string;
        }) => ({
          id: m.slug,
          name: m.display_name,
          provider: "codex" as const,
          description: m.description || `${m.display_name} model from Codex subscription`,
          supportsReasoning: Boolean(
            m.supported_reasoning_levels && m.supported_reasoning_levels.length > 0
          ),
          defaultEffort: (m.default_reasoning_level as ReasoningEffort) || "medium",
          requiresApiKey: false,
        })
      );
    } catch {
      return [];
    }
  }

  /**
   * Starts an interactive CLI device/browser OAuth login flow.
   */
  public async startLoginFlow(
    repo: TaskRepository,
    provider: AgentProvider,
    userId: string,
  ): Promise<ProviderAuthFlow> {
    const flowId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000; // 15 minutes

    const flow: ProviderAuthFlow = {
      id: flowId,
      provider,
      userId,
      phase: "starting",
      message: "Initializing authentication...",
      createdAt: now,
      expiresAt,
    };

    const entry: ActiveFlowEntry = { flow };
    this.activeFlows.set(flowId, entry);

    setTimeout(() => {
      if (entry.process && entry.process.exitCode === null) this.cancelFlow(flowId);
      this.activeFlows.delete(flowId);
    }, expiresAt - now).unref();

    if (provider === "codex") {
      this.runCodexDeviceAuth(repo, entry).catch((err) => {
        console.error(`[auth-relay] Codex flow ${flowId} error:`, err);
        flow.phase = "failed";
        flow.error = err instanceof Error ? err.message : String(err);
      });
    } else if (provider === "claude") {
      this.runClaudeAuth(repo, entry).catch((err) => {
        console.error(`[auth-relay] Claude flow ${flowId} error:`, err);
        flow.phase = "failed";
        flow.error = err instanceof Error ? err.message : String(err);
      });
    }

    return flow;
  }

  /**
   * Runs the OpenAI Codex device login flow (`codex login --device-auth`).
   */
  private async runCodexDeviceAuth(repo: TaskRepository, entry: ActiveFlowEntry): Promise<void> {
    const { flow } = entry;
    const tempDir = await fs.mkdtemp(join(tmpdir(), "codex_auth-"));
    entry.tempDir = tempDir;

    const isWindows = process.platform === "win32";
    const command = isWindows ? "codex.cmd" : "codex";

    const proc = spawn(command, ["login", "--device-auth"], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: tempDir,
        TMP: tempDir,
        HOME: tempDir,
        USERPROFILE: tempDir,
        CODEX_HOME: tempDir,
      },
      cwd: tempDir,
      shell: isWindows,
    });

    entry.process = proc;

    let stdoutBuffer = "";
    const stripAnsi = (str: string) =>
      str.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");

    const handleChunk = (chunk: Buffer) => {
      const rawText = chunk.toString("utf8");
      stdoutBuffer += stripAnsi(rawText);

      // Extract device login URL: https://auth.openai.com/codex/device
      const urlMatch =
        stdoutBuffer.match(/(https:\/\/auth\.openai\.com\/codex\/device[^\s]*)/i) ||
        stdoutBuffer.match(/(https:\/\/auth\.openai\.com[^\s]*)/i);

      // Extract user code: strictly UPPERCASE letters and digits with a dash (e.g. V02H-NNAJ7)
      const codeMatch =
        stdoutBuffer.match(/code[^\n]*\n\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})/i) ||
        stdoutBuffer.match(/\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/);

      const matchedUrl = urlMatch?.[1];
      const matchedCode = codeMatch?.[1];

      if (matchedUrl && matchedCode && flow.phase === "starting") {
        flow.phase = "waiting_for_user";
        flow.authorizationUrl = matchedUrl.replace(/[.,;:)]+$/, "");
        flow.userCode = matchedCode;
        flow.message = `Open ${flow.authorizationUrl} and enter code: ${flow.userCode}`;
      }
    };

    proc.stdout?.on("data", handleChunk);
    proc.stderr?.on("data", handleChunk);

    return new Promise((resolve) => {
      proc.on("close", async (exitCode) => {
        try {
          if (exitCode === 0 && flow.phase !== "cancelled" && Date.now() < flow.expiresAt) {
            const authPath = join(tempDir, "auth.json");
            if (existsSync(authPath)) {
              const authJson = await fs.readFile(authPath, "utf8");
              await repo.saveAuthSession("codex", authJson, flow.userId, "subscription");
              try {
                await repo.updateUser(flow.userId, { defaultModel: "codex", defaultAuthMode: "subscription" });
              } catch {
                // Ignore
              }

              flow.phase = "succeeded";
              flow.message = "Successfully authenticated with ChatGPT subscription!";
            } else {
              flow.phase = "failed";
              flow.error = "Login succeeded but credentials file was not created.";
            }
          } else if (flow.phase !== "cancelled") {
            flow.phase = "failed";
            flow.error = `Codex login exited with code ${exitCode}`;
          }
        } catch (err) {
          flow.phase = "failed";
          flow.error = err instanceof Error ? err.message : String(err);
        } finally {
          // Cleanup temp directory
          try {
            await fs.rm(tempDir, { recursive: true, force: true });
          } catch {
            // Ignore cleanup failure
          }
          resolve();
        }
      });

      proc.on("error", (err) => {
        flow.phase = "failed";
        flow.error = `Failed to spawn codex process: ${err.message}`;
        fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        resolve();
      });
    });
  }

  /**
   * Runs the Claude CLI login flow inside a throwaway HOME so credentials are
   * written per-flow. The CLI must never touch the shared host ~/.claude.json —
   * in a multi-tenant deployment that file would hand every later user the
   * first user's Claude credential.
   */
  private async runClaudeAuth(repo: TaskRepository, entry: ActiveFlowEntry): Promise<void> {
    const { flow } = entry;
    const isWindows = process.platform === "win32";
    const command = isWindows ? "claude.exe" : "claude";

    const tempDir = await fs.mkdtemp(join(tmpdir(), "claude_auth-"));
    entry.tempDir = tempDir;

    flow.phase = "waiting_for_user";
    flow.message = "Starting Claude login. Complete sign-in in your browser.";

    const proc = spawn(command, ["auth", "login", "--claudeai"], {
      cwd: tempDir,
      shell: isWindows,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: tempDir,
        TMP: tempDir,
        HOME: tempDir,
        USERPROFILE: tempDir,
        CLAUDE_CONFIG_DIR: join(tempDir, ".claude"),
      },
    });

    entry.process = proc;

    return new Promise((resolve) => {
      proc.on("close", async (exitCode) => {
        try {
          if (exitCode === 0 && flow.phase !== "cancelled" && Date.now() < flow.expiresAt) {
            const authJson = await this.readIsolatedClaudeCredential(tempDir);
            if (authJson) {
              await repo.saveAuthSession("claude", authJson, flow.userId, "subscription");
              try {
                await repo.updateUser(flow.userId, { defaultModel: "claude", defaultAuthMode: "subscription" });
              } catch {
                // Ignore if user record is not yet created
              }
              flow.phase = "succeeded";
              flow.message = "Successfully authenticated with Claude Code!";
            } else {
              flow.phase = "failed";
              flow.error = "Login succeeded but no credential file was created.";
            }
          } else if (flow.phase !== "cancelled") {
            flow.phase = "failed";
            flow.error = `Claude login exited with code ${exitCode}`;
          }
        } catch (err) {
          flow.phase = "failed";
          flow.error = err instanceof Error ? err.message : String(err);
        } finally {
          try {
            await fs.rm(tempDir, { recursive: true, force: true });
          } catch {
            // Ignore cleanup failure
          }
          resolve();
        }
      });

      proc.on("error", (err) => {
        flow.phase = "failed";
        flow.error = `Failed to spawn claude process: ${err.message}`;
        fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        resolve();
      });
    });
  }

  /**
   * Reads the credential the isolated Claude CLI wrote into the flow's temp
   * HOME. Only this directory is ever read — never the host machine's files.
   */
  private async readIsolatedClaudeCredential(tempDir: string): Promise<string | null> {
    const candidates = [
      join(tempDir, ".claude.json"),
      join(tempDir, ".claude", ".credentials.json"),
      join(tempDir, ".claude", "config.json"),
    ];
    for (const path of candidates) {
      try {
        const content = await fs.readFile(path, "utf8");
        if (content.trim().length > 0) {
          return content;
        }
      } catch {
        // Try next candidate
      }
    }
    return null;
  }

  /**
   * Returns current flow state by ID.
   */
  public getFlowStatus(flowId: string): ProviderAuthFlow | null {
    const entry = this.activeFlows.get(flowId);
    if (!entry) return null;

    // Check expiration
    if (Date.now() > entry.flow.expiresAt && entry.flow.phase === "waiting_for_user") {
      entry.flow.phase = "failed";
      entry.flow.error = "Sign-in timed out. Please try again.";
      if (entry.process && !entry.process.killed) {
        entry.process.kill();
      }
    }

    return entry.flow;
  }

  /**
   * Cancels an active flow.
   */
  public cancelFlow(flowId: string): boolean {
    const entry = this.activeFlows.get(flowId);
    if (!entry) return false;

    entry.flow.phase = "cancelled";
    entry.flow.message = "Sign-in was cancelled.";

    if (entry.process && !entry.process.killed) {
      entry.process.kill();
    }

    if (entry.tempDir) {
      fs.rm(entry.tempDir, { recursive: true, force: true }).catch(() => {});
    }

    return true;
  }
}

export const providerAuthRelay = new ProviderAuthRelay();
