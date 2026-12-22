import type {
  CommandExecutionResult,
  CodexSdkUsageSummary,
  ClaudeSdkUsageSummary,
  FileEntry,
  ReasoningEffort,
  TaskProvider,
  StreamEvent,
} from "@cloud-worker/shared";

export type AgentSdkUsageSummary = CodexSdkUsageSummary | ClaudeSdkUsageSummary;

export type AgentProvider = TaskProvider;

export interface SandboxManagerConfig {
  template?: string;
  templateId?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  envs?: Record<string, string>;
  apiKey?: string;
  allowPublicTraffic?: boolean;
  blockPrivateEgress?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputChars?: number;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
}

export interface ReadFileOptions {
  startLine?: number;
  endLine?: number;
}

export interface WorkspaceInitResult {
  workspacePath: string;
  firewallConfigured?: boolean;
  tools: {
    git?: string;
    node?: string;
    npm?: string;
    python?: string;
  };
}

export interface AgentRunOptions {
  isContinue?: boolean;
  /** Chat history was reconstructed because this VM has no provider session. */
  freshSandbox?: boolean;
}

export interface ClaudeProxyConnection {
  baseUrl: string;
  token: string;
  aliasModel?: string;
}

export type OpenCodeProxyConnection = ClaudeProxyConnection;

export type AgentAuthentication =
  | { provider?: "codex"; authJson?: string; apiKey?: string }
  | { provider: "claude"; claudeProxy: ClaudeProxyConnection }
  | { provider: "opencode"; openCodeProxy: OpenCodeProxyConnection }
  | { provider: "grok-build"; apiKey: string }
  | { provider: "antigravity" }
  | { provider: "claude"; nativeLogin: true };

export type AgentSessionConfig = AgentAuthentication & {
  mcpServers?: import("./mcp").McpEndpoint[];
  hasPersonalSkills?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  githubToken?: string;
  workingBranch?: string;
  baseBranch?: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  isContinue?: boolean;
  /** Owning task id, used to stamp structured events emitted by SDK-backed runs. */
  taskId?: string;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
  /** Receives structured StreamEvents mapped from Codex SDK thread events. */
  onEvent?: (events: StreamEvent[]) => void | Promise<void>;
};

export interface AgentSessionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  diff: string;
  durationMs: number;
  refreshedAuthJson?: string;
  needsAntigravityVerification?: boolean;
  /** Real token usage reported by the Codex SDK on the final turn (undefined for CLI runs). */
  sdkUsage?: AgentSdkUsageSummary;
  /** Final agent message text reported by the Codex SDK for the turn. */
  finalMessage?: string;
}

export type { CommandExecutionResult, FileEntry };
