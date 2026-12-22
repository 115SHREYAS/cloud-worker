import { z } from "zod";
import { ConnectedProviderSchema, type ConnectedProvider } from "./user";
import { McpGrantsSchema } from "./mcp";

export const OPENCODE_GO_MODEL = "kimi-k3";
export const DEFAULT_OPENCODE_MODEL = `opencode-go/${OPENCODE_GO_MODEL}`;
export const ANTIGRAVITY_MODEL = "antigravity";
export const TaskProviderSchema = z.enum([...ConnectedProviderSchema.options, ANTIGRAVITY_MODEL]);
export type TaskProvider = z.infer<typeof TaskProviderSchema>;

export const TaskStatusSchema = z.enum([
  "pending",
  "provisioning",
  "awaiting_auth",
  "awaiting_verification",
  "cloning",
  "running",
  "waiting_input",
  "completed",
  "failed",
  "cancelled",
]);

export type TaskStatus = z.infer<typeof TaskStatusSchema>;

// Git identifiers interpolated into shell commands downstream must never carry
// shell metacharacters; restrict to the character class git itself uses.
const GIT_REF_PATTERN = /^[A-Za-z0-9._\-/]+$/;
const GIT_NAME_PATTERN = /^[A-Za-z0-9._\-]+$/;

export const RepoRefSchema = z.object({
  owner: z.string().min(1, "Repository owner is required").regex(GIT_NAME_PATTERN, "Owner contains invalid characters"),
  repo: z.string().min(1, "Repository name is required").regex(GIT_NAME_PATTERN, "Repository name contains invalid characters"),
  branch: z.string().min(1).regex(GIT_REF_PATTERN, "Branch contains invalid characters").default("main"),
  baseCommit: z.string().regex(GIT_REF_PATTERN, "Base commit contains invalid characters").optional(),
  installationId: z.number().int().positive().optional(),
});

export type RepoRef = z.infer<typeof RepoRefSchema>;

export const ReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export interface ModelOption {
  id: string;
  name: string;
  provider: TaskProvider;
  description: string;
  supportsReasoning: boolean;
  defaultEffort?: ReasoningEffort;
  supportedEfforts?: ReasoningEffort[];
  badge?: string;
  requiresApiKey?: boolean;
}

export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";

export const ClaudeCodeModelSchema = z.enum(["claude-code/sonnet", "claude-code/opus", "claude-code/haiku"]);
export const CLAUDE_CODE_MODELS: ModelOption[] = ClaudeCodeModelSchema.options.map((id) => {
  const alias = id.slice("claude-code/".length);
  const name = "Claude " + alias.charAt(0).toUpperCase() + alias.slice(1);
  return { id, name, provider: "claude", description: name, badge: "Subscription", supportsReasoning: false };
});

// Keep the billing route in the persisted task ID, even for models also
// offered directly by Anthropic or OpenAI.
export const OpenCodeModelSchema = z.string().regex(/^opencode(-go)?\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
  .transform((id) => ({
    go: id.startsWith("opencode-go/"),
    model: id.slice(id.indexOf("/") + 1),
  }));

// Keep automatic routers and credit-billed third-party models out of the
// subscription catalog. https://docs.grok.com/build/agents-window/models-and-pricing
export const GROK_BUILD_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5", "composer-2.5"] as const;

// Preserve the billing provider even when the SDK returns a third-party model.
export const GrokBuildModelSchema = z.string().regex(/^grok-build\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
  .transform((id) => id.slice("grok-build/".length));

export const AVAILABLE_MODELS: ModelOption[] = [
  // OpenAI Codex models
  {
    id: "gpt-6-luna",
    name: "GPT-6-Luna",
    provider: "codex",
    description: "Frontier model for code and deep thought (ChatGPT Subscription)",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: false,
  },
  {
    id: "gpt-5.6-luna",
    name: "GPT-5.6-Luna",
    provider: "codex",
    description: "Smart, efficient, and versatile frontier model for code and deep thought (ChatGPT Subscription)",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: false,
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT-5.6-Terra",
    provider: "codex",
    description: "Balanced model for straightforward programming work (ChatGPT Subscription)",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: false,
  },
  {
    id: "gpt-5.5",
    name: "GPT-5.5",
    provider: "codex",
    description: "Fast coding model for iterations and bugfixes (ChatGPT Subscription)",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: false,
  },
  {
    id: "codex",
    name: "OpenAI Codex Default",
    provider: "codex",
    description: "Standard autonomous harness using your ChatGPT Plus/Pro subscription or default CLI model",
    supportsReasoning: false,
    requiresApiKey: false,
  },
  {
    id: "gpt-4o",
    name: "GPT-4o",
    provider: "codex",
    description: "Versatile foundation model for vision and code (Requires OpenAI API Key)",
    supportsReasoning: false,
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: "o3-mini",
    name: "OpenAI o3-mini",
    provider: "codex",
    description: "High-speed reasoning model tailored for math and coding benchmarks (Requires OpenAI API Key)",
    supportsReasoning: true,
    defaultEffort: "medium",
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: "o3",
    name: "OpenAI o3",
    provider: "codex",
    description: "Frontier deep reasoning model for intricate architectural engineering (Requires OpenAI API Key)",
    supportsReasoning: true,
    defaultEffort: "high",
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: "o1",
    name: "OpenAI o1",
    provider: "codex",
    description: "Multi-step reasoning and algorithmic problem solver (Requires OpenAI API Key)",
    supportsReasoning: true,
    defaultEffort: "medium",
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: "gpt-4.5-preview",
    name: "GPT-4.5 Preview",
    provider: "codex",
    description: "Massive world knowledge and precision instruction following (Requires OpenAI API Key)",
    supportsReasoning: false,
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: "gpt-4o-mini",
    name: "GPT-4o mini",
    provider: "codex",
    description: "Lightweight, ultra-fast model for small script changes (Requires OpenAI API Key)",
    supportsReasoning: false,
    badge: "API Key",
    requiresApiKey: true,
  },
  {
    id: DEFAULT_OPENCODE_MODEL,
    name: "Kimi K3",
    provider: "opencode",
    description: "Coding model using your OpenCode Go plan",
    supportsReasoning: false,
    requiresApiKey: true,
  },
  {
    id: ANTIGRAVITY_MODEL,
    name: "Antigravity default",
    provider: "antigravity",
    description: "Use Google Antigravity's default model with per-task Google sign-in.",
    supportsReasoning: false,
  },

  // Claude API models
  {
    id: DEFAULT_CLAUDE_MODEL,
    name: "Claude Sonnet 5.5",
    provider: "claude",
    description: "General-purpose coding and reasoning",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: true,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    provider: "claude",
    description: "Fast code iteration and concise refactors",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: true,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    provider: "claude",
    description: "Complex coding and reasoning across large workspaces",
    supportsReasoning: true,
    defaultEffort: "medium",
    requiresApiKey: true,
  },
];

export function resolveTaskProvider(model: string): TaskProvider {
  const id = model.toLowerCase();
  if (id === ANTIGRAVITY_MODEL) return "antigravity";
  if (id.startsWith("grok-build")) return "grok-build";
  if (id.startsWith("opencode")) return "opencode";
  return id.includes("claude") || id.includes("anthropic") ? "claude" : "codex";
}

export function resolveClaudeModel(model: string): string {
  switch (model.toLowerCase()) {
    case "claude":
    case "claude-3-7-sonnet-20250219":
    case "claude-3-5-sonnet-20241022":
      return DEFAULT_CLAUDE_MODEL;
    case "claude-3-5-haiku-20241022":
      return "claude-haiku-5-5";
    case "claude-3-opus-20240229":
      return "claude-opus-5-5";
    default:
      return model;
  }
}

export function getSubscriptionModels(provider?: ConnectedProvider): ModelOption[] {
  return AVAILABLE_MODELS.filter((m) => {
    if (m.provider === "antigravity") return false;
    if (provider && m.provider !== provider) return false;
    return !m.requiresApiKey;
  });
}

export function getAvailableModels(
  provider?: TaskProvider,
  hasApiKey = false,
): ModelOption[] {
  return AVAILABLE_MODELS.filter((m) => {
    if (provider && m.provider !== provider) return false;
    if (!hasApiKey && m.requiresApiKey) return false;
    return true;
  });
}

export const CreateTaskInputSchema = z.object({
  mcpServers: McpGrantsSchema.optional(),
  repo: RepoRefSchema,
  prompt: z.string().min(5, "Prompt must be at least 5 characters long"),
  model: z.string().default("codex").refine(
    (model) => resolveTaskProvider(model) !== "opencode" || OpenCodeModelSchema.safeParse(model).success,
    "Select an OpenCode model from your workspace.",
  ).refine(
    (model) => !model.startsWith("claude-code/") || ClaudeCodeModelSchema.safeParse(model).success,
    "Choose a Claude Code model.",
  ),
  harness: TaskProviderSchema.optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
}).refine(({ harness, model, reasoningEffort, mcpServers }) => {
  if (harness !== "grok-build" && resolveTaskProvider(model) !== "grok-build") return true;
  return (!harness || harness === "grok-build") && GrokBuildModelSchema.safeParse(model).success
    && !reasoningEffort && !mcpServers?.length;
}, "Select a Grok Build model without custom reasoning or MCP servers.").transform(({ harness, ...input }) => {
  if (harness !== "antigravity" && resolveTaskProvider(input.model) !== "antigravity") return input;
  return { ...input, model: ANTIGRAVITY_MODEL, reasoningEffort: undefined };
});

export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});

export type TokenUsage = z.infer<typeof TokenUsageSchema>;

const GitSha = z.string().regex(/^[a-f0-9]{40}$/);

export const BranchReviewSchema = z.object({
  revision: z.string().uuid(),
  turn: z.number().int().positive(),
  head: GitSha.optional(),
  mergeBase: GitSha.optional(),
  pushedHead: GitSha.optional(),
  delivery: z.enum(["pending", "pushed", "local", "failed"]),
  problem: z.string().optional(),
  complete: z.boolean(),
  hasChanges: z.boolean(),
  title: z.string(),
  body: z.string(),
  publishingUntil: z.number().optional(),
});
export type BranchReview = z.infer<typeof BranchReviewSchema>;

export const ReviewActionSchema = z.object({
  revision: z.string().uuid(),
  head: GitSha,
});
export const ResumeTaskSchema = ReviewActionSchema.extend({
  prompt: z.string().trim().min(1).max(32000),
  updatePullRequest: z.boolean().optional(),
}).strict();
export const PublishReviewSchema = ReviewActionSchema.extend({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(60000),
  draft: z.boolean(),
  finishSession: z.boolean(),
}).strict();
export type PublishReview = z.infer<typeof PublishReviewSchema>;

export const TaskSchema = z.object({
  mcpServers: McpGrantsSchema.optional(),
  id: z.string(),
  status: TaskStatusSchema,
  repo: RepoRefSchema,
  prompt: z.string(),
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  workingBranch: z.string(),
  sandboxId: z.string().optional(),
  pullRequestUrl: z.string().url().optional(),
  review: BranchReviewSchema.optional(),
  resumedAt: z.number().optional(),
  diff: z.string().optional(),
  tokenUsage: TokenUsageSchema.optional(),
  error: z.string().optional(),
  queuedPrompt: z.string().optional(),
  currentTurn: z.number().int().positive().optional(),
  warmExpiresAt: z.string().datetime().optional(),
  sandboxExpiresAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
});

export type Task = z.infer<typeof TaskSchema>;

export const TaskSummarySchema = TaskSchema.pick({
  id: true,
  status: true,
  repo: true,
  prompt: true,
  createdAt: true,
  completedAt: true,
});

export type TaskSummary = z.infer<typeof TaskSummarySchema>;
