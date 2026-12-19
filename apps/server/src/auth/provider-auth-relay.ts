import { existsSync, readFileSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import type { TaskRepository } from "../db/repository.ts";
import type { ModelOption, ReasoningEffort, ProviderAuthFlow, ConnectedProvider } from "@cloud-worker/shared";

import { claudeTerminals } from "./claude-terminal.ts";
import { signInGrokBuild, type GrokBuildClient } from "./grok-build.ts";
import { signInOpenCode } from "./opencode-session.ts";
import type { FetchProviderModels } from "./provider-models.ts";

interface ActiveFlowEntry {
  flow: ProviderAuthFlow;
  controller: AbortController;
  write?: (ciphertext: string) => Promise<void>;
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
    userId: string,
    provider: ConnectedProvider,
    request?: FetchProviderModels,
    grokBuildClient?: GrokBuildClient,
  ): Promise<ProviderAuthFlow> {
    this.cancelForUser(userId, provider);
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

    const entry: ActiveFlowEntry = { flow, controller: new AbortController() };
    this.activeFlows.set(flowId, entry);

    const { signal } = entry.controller;
    const timeout = setTimeout(() => {
      if (this.cancelFlow(flowId)) {
        flow.phase = "failed";
        flow.error = "Sign-in timed out. Try again.";
      }
    }, expiresAt - now);
    timeout.unref();
    const start = {
      "grok-build": () => signInGrokBuild(repo, flow, signal, grokBuildClient),
      opencode: () => signInOpenCode(repo, flow, signal, request),
      claude: () => claudeTerminals.login(repo, flow, signal, (write) => { entry.write = write; }),
      codex: () => this.runCodexDeviceAuth(repo, entry),
    };
    const job = start[provider]();
    void job.catch(() => {
      if (signal.aborted) return;
      flow.phase = "failed";
      flow.error = provider === "claude"
        ? "Claude Code could not finish sign-in. Check E2B access and try again."
        : "Could not complete sign-in. Try again.";
    }).finally(() => {
      clearTimeout(timeout);
      delete entry.write;
      delete flow.terminalPublicKey;
      delete flow.authorizationUrl;
      delete flow.userCode;
      setTimeout(() => this.activeFlows.delete(flowId), 60_000).unref();
    });
    return flow;
  }

  async sendTerminalInput(id: string, userId: string, ciphertext: string) {
    const entry = this.activeFlows.get(id);
    if (!entry?.write || entry.flow.userId !== userId || entry.flow.phase !== "waiting_for_user" ||
        entry.flow.expiresAt <= Date.now()) return false;
    await entry.write(ciphertext);
    return true;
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
   * Returns current flow state by ID.
   */
  public getFlowStatus(flowId: string): ProviderAuthFlow | null {
    const entry = this.activeFlows.get(flowId);
    if (!entry) return null;

    // Check expiration
    if (Date.now() > entry.flow.expiresAt && entry.flow.phase === "waiting_for_user") {
      this.cancelFlow(flowId);
      entry.flow.phase = "failed";
      entry.flow.error = "Sign-in timed out. Please try again.";
      if (entry.process && !entry.process.killed) {
        entry.process.kill();
      }
    }

    return entry.flow;
  }

  cancelForUser(userId: string, provider?: ConnectedProvider) {
    for (const { flow } of this.activeFlows.values()) {
      if (flow.userId === userId && (!provider || flow.provider === provider)) this.cancelFlow(flow.id);
    }
  }

  /**
   * Cancels an active flow.
   */
  public cancelFlow(flowId: string): boolean {
    const entry = this.activeFlows.get(flowId);
    if (!entry || ["failed", "succeeded", "cancelled"].includes(entry.flow.phase)) return false;
    entry.controller.abort();
    entry.flow.phase = "cancelled";
    delete entry.flow.authorizationUrl;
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
