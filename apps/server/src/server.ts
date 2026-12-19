import { z } from "zod";
import {
  CreateTaskInputSchema,
  ResumeTaskSchema,
  PublishReviewSchema,
  MCP_SELECTION_CHANGED,
  ClaudeApiKeySchema,
  resolveTaskProvider,
  OpenCodeGoKeySchema,
  ConnectedProviderSchema,
  TaskProviderSchema,
  AntigravityCodeSchema,
  AntigravityVerificationRetrySchema,
  ProviderAuthFlowSchema,
  TerminalInputSchema,
  CLAUDE_CODE_MODELS,
  ClaudeCodeModelSchema,
  SaveCredentialsInputSchema,
  UpdateOnboardingInputSchema,
  AVAILABLE_MODELS,
  DevicePushRequestSchema,
  PushEndpointSchema,
  type StreamEvent,
  type GitHubInstallation,
} from "@cloud-worker/shared";
import { SandboxManager, readAntigravityChallenge, readAntigravityVerificationUrl, submitAntigravityCode } from "@cloud-worker/sandbox";
import { providerModels, type FetchProviderModels } from "./auth/provider-models.ts";
import { ReviewConflict, type TaskRepository } from "./db/repository.ts";
import { publishReview, resumeReview, ReviewError } from "./github/review.ts";
import type { EventBus } from "./events/event-bus.ts";
import { dedupeReplayOverlap } from "./events/replay.ts";
import type { TaskQueue } from "./queue/task-queue.ts";
import type { GitHubTokenManager } from "./github/token-manager.ts";
import { handleGitHubWebhook, extractAccountInfo } from "./github/index.ts";
import { verify } from "@octokit/webhooks-methods";
import { RateLimiter } from "./security/rate-limiter.ts";
import {
  createSessionToken,
  verifySessionToken,
  parseCookies,
  createSessionCookie,
  createLogoutCookie,
  createOAuthStateCookie,
  createClearOAuthStateCookie,
  type SessionPayload,
} from "./security/session.ts";
import { randomBytes } from "crypto";
import { providerAuthRelay } from "./auth/provider-auth-relay.ts";
import { grokBuildModels, parseGrokBuildSession, serializeGrokWrite, type GrokBuildClient } from "./auth/grok-build.ts";
import { claudeTerminals } from "./auth/claude-terminal.ts";
import { openCodeAccess, parseOpenCodeSession } from "./auth/opencode-session.ts";
import { CLAUDE_PROXY_PATH, type ClaudeInferenceProxy } from "./auth/claude-inference-proxy.ts";
import { OPENCODE_PROXY_PATH, type OpenCodeInferenceProxy } from "./auth/opencode-inference-proxy.ts";
import type { TaskWorker } from "./queue/task-worker.ts";
import { handleSkills } from "./skills.ts";
import type { TaskPush } from "./task-push.ts";
import { handleMcp, resolveGrants } from "./mcp/library.ts";

export interface ServerOptions {
  port?: number;
  repo: TaskRepository;
  eventBus: EventBus;
  queue: TaskQueue;
  worker?: TaskWorker;
  claudeProxy?: ClaudeInferenceProxy;
  openCodeProxy?: OpenCodeInferenceProxy;
  fetchProviderModels?: FetchProviderModels;
  grokBuildClient?: GrokBuildClient;
  tokenManager?: GitHubTokenManager;
  taskLimiter?: RateLimiter;
  webhookLimiter?: RateLimiter;
  taskPush?: TaskPush;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const allowed = (process.env.CORS_ORIGIN || process.env.APP_URL || "http://localhost:3000")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Cookie",
    "Access-Control-Allow-Credentials": "true",
  };

  // Same-origin requests carry no Origin header and need no CORS headers.
  // Allowlisted cross-origin requests get their origin reflected; anything
  // else receives no Access-Control-Allow-Origin, so browsers block the read.
  if (origin && allowed.includes(origin.replace(/\/+$/, ""))) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function resolveClientOrigin(): string {
  return (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
}

function getCurrentUserSession(req: Request): SessionPayload | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return verifySessionToken(token);
  }
  const cookieHeader = req.headers.get("cookie");
  const cookies = parseCookies(cookieHeader);
  if (cookies.cw_session) {
    return verifySessionToken(cookies.cw_session);
  }
  return null;
}

type CorsHeaders = ReturnType<typeof buildCorsHeaders>;

function unauthorized(corsHeaders: CorsHeaders): Response {
  return Response.json(
    { error: "Authentication required" },
    { status: 401, headers: corsHeaders },
  );
}

// Returns 404 instead of 403 for ownership mismatches so task IDs cannot be probed
function taskNotFound(corsHeaders: CorsHeaders): Response {
  return Response.json(
    { error: "Task not found" },
    { status: 404, headers: corsHeaders },
  );
}

export function serveDatabaseUnavailable(port: number) {
  return Bun.serve({
    port,
    fetch(req) {
      const headers = buildCorsHeaders(req.headers.get("origin"));
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
      return Response.json(
        { status: "unavailable", error: "Database temporarily unavailable. Try again later." },
        { status: 503, headers: { ...headers, "Retry-After": "60" } },
      );
    },
  });
}

export function createServer(options: ServerOptions, standby?: Bun.Server<undefined>) {
  const { port = 3001, repo, eventBus, queue, worker, tokenManager } = options;
  const taskLimiter = options.taskLimiter ?? new RateLimiter({ windowMs: 60_000, maxRequests: 20 });
  const webhookLimiter = options.webhookLimiter ?? new RateLimiter({ windowMs: 60_000, maxRequests: 60 });

  async function ownedInstallations(session: SessionPayload): Promise<GitHubInstallation[]> {
    if (!session.githubId || !tokenManager?.isConfigured()) return [];
    try {
      const { data } = await tokenManager.getAppOctokit().rest.apps.getUserInstallation({ username: session.username });
      if (!data.account || !("type" in data.account) || data.account.type !== "User" || data.account.id !== session.githubId) return [];
      const installation: GitHubInstallation = {
        id: data.id,
        accountLogin: extractAccountInfo(data.account).login,
        accountType: "User",
        repositorySelection: data.repository_selection === "selected" ? "selected" : "all",
        createdAt: data.created_at,
        updatedAt: data.updated_at,
      };
      await repo.saveInstallation(installation);
      return [installation];
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 404) return [];
      throw error;
    }
  }

  async function grokSession(userId: string) {
    const record = await repo.getAuthSessionRecord("grok-build", userId);
    return record?.authMode === "subscription" ? parseGrokBuildSession(record.authJson) : null;
  }

  async function grokCatalog(userId: string, selectedModel?: string) {
    const auth = await grokSession(userId);
    if (!auth) return { error: "Sign in to Grok Build in Settings to choose a model.", status: 409 };
    try {
      const models = await grokBuildModels(auth.apiKey, options.grokBuildClient);
      if (!models.length) return { error: "No supported Grok Build subscription models are available.", status: 403 };
      if (selectedModel && !models.some(model => model.id === selectedModel)) {
        return { error: "Choose an available model from your Grok Build subscription.", status: 400 };
      }
      return { models };
    } catch {
      return { error: "Could not load Grok Build models. Retry or sign in again in Settings.", status: 502 };
    }
  }

  async function openCodeModelsForUser(userId: string) {
    const record = await repo.getAuthSessionRecord("opencode", userId);
    if (record?.authMode === "subscription") {
      const auth = await openCodeAccess(repo, userId, options.fetchProviderModels).catch(() => null);
      if (!auth) return { error: "Sign in to OpenCode Go again.", status: 400 };
      const result = await providerModels("opencode", auth.access, options.fetchProviderModels, auth.orgId);
      if ("error" in result) return result;
      return { models: result.models.filter((model) => model.id.startsWith("opencode-go/"))
        .map((model) => ({ ...model, requiresApiKey: false })) };
    }
    const key = OpenCodeGoKeySchema.safeParse(record?.authJson);
    if (record?.authMode !== "api_key" || !key.success) return { models: [] };
    return providerModels("opencode", key.data, options.fetchProviderModels);
  }

  const loginLimiter = new RateLimiter({ windowMs: 15 * 60_000, maxRequests: 5 });
  const antigravityCodeLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 6 });
  const skillLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 60 });
  const pushLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 30 });
  const mcpLimiter = new RateLimiter({ windowMs: 60_000, maxRequests: 30 });
  const handler = {
    port,
    async fetch(req: Request, server: Bun.Server<undefined>): Promise<Response> {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method.toUpperCase();
      if (options.claudeProxy && path.startsWith(`${CLAUDE_PROXY_PATH}/`)) {
        server.timeout(req, 0);
        return options.claudeProxy.forward(req, url);
      }
      if (options.openCodeProxy && path.startsWith(`${OPENCODE_PROXY_PATH}/`)) {
        server.timeout(req, 0);
        return options.openCodeProxy.forward(req, url);
      }
      const CORS_HEADERS = buildCorsHeaders(req.headers.get("origin"));

      // Handle CORS preflight
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: CORS_HEADERS,
        });
      }

      try {
        if (req.headers.has("origin") && method !== "GET" && !CORS_HEADERS["Access-Control-Allow-Origin"]) {
          return Response.json({ error: "Origin is not allowed" }, { status: 403, headers: CORS_HEADERS });
        }
        const session = getCurrentUserSession(req);

        // Health check
        if (path === "/health" && method === "GET") {
          return Response.json(
            {
              status: "ok",
              service: "cloud-worker-server",
              runtime: "bun",
              timestamp: Date.now(),
            },
            { headers: CORS_HEADERS },
          );
        }

        if (path === "/api/mcp" && (method === "GET" || method === "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          if (method === "POST" && !mcpLimiter.check(session.sub).allowed) {
            return Response.json({ error: "Too many MCP requests. Try again in a minute." }, { status: 429, headers: CORS_HEADERS });
          }
          return await handleMcp(req, repo, session.sub, CORS_HEADERS);
        }

        if (path === "/api/skills" && (method === "GET" || method === "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          if (!skillLimiter.check(session.sub).allowed) {
            return Response.json({ error: "Too many skill requests. Try again in a minute." }, { status: 429, headers: CORS_HEADERS });
          }
          return await handleSkills(req, repo, session.sub, CORS_HEADERS);
        }

        if (path === "/api/push" && (method === "GET" || method === "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          const publicKey = options.taskPush?.publicKey ?? null;
          if (method === "GET") return Response.json({ publicKey }, { headers: CORS_HEADERS });
          if (!pushLimiter.check(session.sub).allowed) {
            return Response.json({ error: "Try again in a minute." }, { status: 429, headers: CORS_HEADERS });
          }
          const parsed = DevicePushRequestSchema.safeParse(await req.json().catch(() => null));
          if (!parsed.success) {
            return Response.json({ error: "This browser's notification subscription is unsupported or invalid." }, { status: 400, headers: CORS_HEADERS });
          }
          const input = parsed.data;
          if (input.action === "enable") {
            if (!publicKey) return Response.json({ error: "Notifications are unavailable." }, { status: 503, headers: CORS_HEADERS });
            await repo.savePushSubscription(session.sub, input.subscription);
            return Response.json({ enabled: true }, { headers: CORS_HEADERS });
          }
          if (input.action === "disable") await repo.removePushSubscription(session.sub, input.endpoint);
          const enabled = input.action === "status" && (await repo.listPushSubscriptions(session.sub, input.endpoint)).length > 0;
          return Response.json({ enabled }, { headers: CORS_HEADERS });
        }

        // List tasks (session user's tasks only)
        if (path === "/api/tasks" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          const limitParam = url.searchParams.get("limit");
          const parsedLimit = limitParam ? parseInt(limitParam, 10) : 50;
          const limit = Number.isNaN(parsedLimit) ? 50 : Math.min(Math.max(1, parsedLimit), 100);
          const tasks = await repo.listTasks(limit, session.sub);
          return Response.json({ tasks: tasks.map(task => task.review ? { ...task, diff: undefined } : task) }, { headers: CORS_HEADERS });
        }

        // Create task (authenticated users only)
        if (path === "/api/tasks" && method === "POST") {
          if (!session) return unauthorized(CORS_HEADERS);
          const limitCheck = taskLimiter.check(session.sub);
          if (!limitCheck.allowed) {
            return Response.json(
              { error: "Too many task creation requests. Please try again later." },
              {
                status: 429,
                headers: {
                  ...CORS_HEADERS,
                  "Retry-After": String(Math.ceil(Math.max(0, limitCheck.resetAtMs - Date.now()) / 1000)),
                },
              },
            );
          }

          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          const parsed = CreateTaskInputSchema.safeParse(body);
          if (!parsed.success) {
            return Response.json(
              { error: "Validation failed", details: parsed.error.format() },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          const input = parsed.data;
          const provider = resolveTaskProvider(input.model);
          if (provider === "grok-build") {
            const catalog = await grokCatalog(session.sub, input.model);
            if (catalog.error) return Response.json({ error: catalog.error }, { status: catalog.status, headers: CORS_HEADERS });
          }
          if (provider === "opencode") {
            if (!input.repo.installationId) {
              return Response.json({ error: "OpenCode requires a connected GitHub repository." }, { status: 400, headers: CORS_HEADERS });
            }
            const catalog = await openCodeModelsForUser(session.sub);
            if ("error" in catalog) return Response.json({ error: catalog.error }, { status: catalog.status, headers: CORS_HEADERS });
            if (!catalog.models.some((model) => model.id === input.model)) {
              return Response.json({ error: "Choose a model from your connected OpenCode workspace." }, { status: 400, headers: CORS_HEADERS });
            }
          }
          if (ClaudeCodeModelSchema.safeParse(input.model).success && !claudeTerminals.has(session.sub)) {
            return Response.json({ error: "Sign in to Claude Code in Settings → Provider to start a new sandbox." },
              { status: 409, headers: CORS_HEADERS });
          }
          const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const workingBranch = `agent/patch-${taskId}`;

          // A task may only target installations linked to the requesting user's
          // account — otherwise any authenticated user could clone another
          // account's private repositories into a sandbox they watch.
          if (input.repo.installationId) {
            const userInstalls = await ownedInstallations(session);
            if (!userInstalls.some((i) => i.id === input.repo.installationId)) {
              return Response.json(
                {
                  error:
                    "This repository's GitHub App installation is not linked to your account. Install the GitHub App from settings first.",
                },
                { status: 400, headers: CORS_HEADERS },
              );
            }
          }

          // Only authenticated task submissions opt into personal skills. Webhooks
          // bypass this route, and no client can supply another account's revision.
          const skillRevision = provider === "codex" || provider === "claude"
            ? await repo.getSkillRevision(session.sub) ?? undefined : undefined;
          if (provider === "antigravity" && input.mcpServers?.length) {
            return Response.json({ error: "Antigravity tasks do not support MCP servers." }, { status: 400, headers: CORS_HEADERS });
          }
          const mcpServers = provider === "antigravity" || provider === "grok-build" ? [] : await resolveGrants(repo, session.sub, input.mcpServers);
          if (!mcpServers) {
            return Response.json({ code: MCP_SELECTION_CHANGED, error: "Your MCP servers changed. Review your selection and try again." },
              { status: 409, headers: CORS_HEADERS });
          }
          const task = await repo.createTask(taskId, { ...input, mcpServers }, workingBranch, session.sub, skillRevision);
          await queue.enqueue(taskId);

          return Response.json({ task }, { status: 201, headers: CORS_HEADERS });
        }

        const reviewRoute = path.match(/^\/api\/tasks\/([^/]+)\/(changes|resume|pull-request)$/);
        if (reviewRoute && method === (reviewRoute[2] === "changes" ? "GET" : "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(reviewRoute[1]!);
          if (!task || task.userId !== session.sub) return taskNotFound(CORS_HEADERS);
          const respond = (value: unknown, status = 200) => Response.json(value, { status, headers: CORS_HEADERS });
          if (method === "GET") return respond({ review: task.review, diff: task.diff ?? "" });
          const body = await req.json().catch(() => null);
          try {
            if (reviewRoute[2] === "resume") {
              const input = ResumeTaskSchema.safeParse(body);
              if (!input.success) return respond({ error: "Enter a valid follow-up for this review." }, 400);
              if (!taskLimiter.check(session.sub).allowed) return respond({ error: "Too many requests. Try again later." }, 429);
              if (ClaudeCodeModelSchema.safeParse(task.model).success && !claudeTerminals.has(session.sub)) {
                return respond({ error: "Sign in to Claude Code in Settings → Provider to resume." }, 409);
              }
              if (resolveTaskProvider(task.model) === "grok-build") {
                const catalog = await grokCatalog(session.sub, task.model);
                if (catalog.error) return respond({ error: catalog.error }, catalog.status);
              }
              const pending = await resumeReview(repo, task, queue, tokenManager, input.data);
              return respond({ resumedAt: pending.resumedAt }, 202);
            }
            const input = PublishReviewSchema.safeParse(body);
            if (!input.success) return respond({ error: "Check the PR title, description and review revision." }, 400);
            return respond(await publishReview(repo, task, tokenManager, worker, input.data));
          } catch (error) {
            if (error instanceof ReviewConflict) return respond({ error: error.message }, 409);
            if (error instanceof ReviewError) return respond({ error: error.message }, error.status);
            if (error instanceof Error && "status" in error && error.status === 404) {
              return respond({ error: "Branch or repository unavailable. Check your GitHub access." }, 409);
            }
            return respond({ error: "GitHub request failed. Check access and the branch, then try again." }, 502);
          }
        }

        // The short-lived Google challenge travels through the VM and this owner-only route.
        const antigravityAuthMatch = path.match(/^\/api\/tasks\/([^/]+)\/antigravity-auth$/);
        if (antigravityAuthMatch?.[1] && (method === "GET" || method === "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(antigravityAuthMatch[1]);
          if (!task || task.userId !== session.sub || resolveTaskProvider(task.model) !== "antigravity") return taskNotFound(CORS_HEADERS);

          if (method === "POST" && !antigravityCodeLimiter.check(session.sub).allowed) {
            return Response.json({ error: "Too many sign-in attempts. Try again in a minute." }, { status: 429, headers: CORS_HEADERS });
          }
          const body = method === "POST" ? AntigravityCodeSchema.safeParse(await req.json().catch(() => null)) : undefined;
          if (body && !body.success) {
            return Response.json({ error: "Enter the one-time code shown by Google." }, { status: 400, headers: CORS_HEADERS });
          }
          if (task.status === "awaiting_auth" && task.sandboxId) {
            try {
              const sandbox = worker?.getActiveSandbox(task.id) ?? await SandboxManager.connect(task.sandboxId, undefined, 1000);
              if (body?.success) {
                if (await submitAntigravityCode(sandbox, body.data.code)) return new Response(null, { status: 204, headers: CORS_HEADERS });
              } else {
                  return Response.json({ challenge: await readAntigravityChallenge(sandbox) }, {
                    headers: { ...CORS_HEADERS, "Cache-Control": "no-store" },
                  });
              }
            } catch {
              // The VM may already have expired or been cancelled.
            }
          }
          if (method === "GET") return Response.json({ challenge: null }, { headers: CORS_HEADERS });
          return Response.json({ error: "This sign-in challenge is no longer active." }, { status: 409, headers: CORS_HEADERS });
        }

        const verificationMatch = path.match(/^\/api\/tasks\/([^/]+)\/antigravity-verification$/);
        if (verificationMatch?.[1] && (method === "GET" || method === "POST")) {
          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(verificationMatch[1]);
          if (!task || task.userId !== session.sub || resolveTaskProvider(task.model) !== "antigravity") return taskNotFound(CORS_HEADERS);

          if (task.status === "awaiting_verification" && task.sandboxId) {
            if (method === "POST") {
              const input = AntigravityVerificationRetrySchema.safeParse(await req.json().catch(() => null));
              if (input.success && worker?.retryAntigravityVerification(task.id, input.data.challengeId)) {
                return new Response(null, { status: 204, headers: CORS_HEADERS });
              }
            } else if (worker) {
              const challenge = worker.getAntigravityVerification(task.id);
              const sandbox = worker.getActiveSandbox(task.id);
              if (challenge && sandbox) {
                const url = await readAntigravityVerificationUrl(sandbox);
                if (worker.getAntigravityVerification(task.id)?.challengeId === challenge.challengeId) {
                  return Response.json({ ...challenge, url }, { headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } });
                }
              }
            }
          }
          return Response.json({ error: "This verification request is no longer active." }, { status: 409, headers: CORS_HEADERS });
        }

        // Task stream (SSE)
        const streamMatch = path.match(/^\/api\/tasks\/([^/]+)\/stream$/);
        if (streamMatch && method === "GET") {
          const taskId = streamMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }

          // Warm review sessions can be silent longer than Bun's default idle timeout.
          server.timeout(req, 0);
          const encoder = new TextEncoder();
          let pingTimer: ReturnType<typeof setInterval> | undefined;
          let unsubscribe: (() => void) | undefined;
          let isCancelled = false;

          const readable = new ReadableStream({
            async start(controller) {
              const sendEvent = (event: StreamEvent) => {
                if (isCancelled) return;
                // A previous worker can still be flushing its terminal events after a restart.
                if ((event.type === "status" || event.type === "done" || event.type === "error" ||
                  event.type === "prompt_queued") && event.resumedAt !== task.resumedAt) return;
                try {
                  const line = `data: ${JSON.stringify(event)}\n\n`;
                  controller.enqueue(encoder.encode(line));
                } catch {
                  // Client disconnected
                }
              };

              const liveBuffer: StreamEvent[] = [];
              let isReplaying = true;

              // Subscribe to live events immediately to prevent event loss
              unsubscribe = eventBus.subscribe(taskId, (event) => {
                if (isReplaying) {
                  liveBuffer.push(event);
                } else {
                  sendEvent(event);
                }
              });

              // Replay historical logs
              const logs = await repo.getLogs(taskId);

              if (isCancelled) {
                if (unsubscribe) unsubscribe();
                return;
              }

              for (const log of logs) {
                sendEvent(log);
              }

              // Replay buffered live events that arrived during the DB fetch,
              // skipping ones the log snapshot already captured
              isReplaying = false;
              for (const liveEvent of dedupeReplayOverlap(logs, liveBuffer)) {
                sendEvent(liveEvent);
              }

              if (isCancelled) {
                if (unsubscribe) unsubscribe();
                return;
              }

              // Keepalive ping every 15 seconds
              pingTimer = setInterval(() => {
                if (isCancelled) {
                  if (pingTimer) clearInterval(pingTimer);
                  return;
                }
                try {
                  const pingLine = `data: ${JSON.stringify({ type: "ping", timestamp: Date.now() })}\n\n`;
                  controller.enqueue(encoder.encode(pingLine));
                } catch {
                  if (pingTimer) clearInterval(pingTimer);
                }
              }, 15_000);
            },
            cancel() {
              isCancelled = true;
              if (pingTimer) clearInterval(pingTimer);
              if (unsubscribe) unsubscribe();
            },
          });

          return new Response(readable, {
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              "Connection": "keep-alive",
              "X-Accel-Buffering": "no",
            },
          });
        }

        // Get single task
        const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
        if (taskMatch && method === "GET") {
          const taskId = taskMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }
          return Response.json({ task }, { headers: CORS_HEADERS });
        }

        // Get task logs
        const logsMatch = path.match(/^\/api\/tasks\/([^/]+)\/logs$/);
        if (logsMatch && method === "GET") {
          const taskId = logsMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }

          const logs = await repo.getLogs(taskId);
          return Response.json({ taskId, logs }, { headers: CORS_HEADERS });
        }

        // Cancel task
        const cancelMatch = path.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
        if (cancelMatch && method === "POST") {
          const taskId = cancelMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }

          if (task.review && ["completed", "failed", "cancelled"].includes(task.status)) {
            return Response.json({ error: "Session already ended." }, { status: 409, headers: CORS_HEADERS });
          }
          const cancelled = await queue.cancel(taskId, task.resumedAt);
          await repo.updateTask(taskId, {
            status: "cancelled",
            completedAt: new Date().toISOString(),
          });

          const cancellation: StreamEvent = {
            type: "status",
            taskId,
            resumedAt: task.resumedAt,
            status: "cancelled",
            message: "Task cancelled by user",
            timestamp: Date.now(),
          };
          if (resolveTaskProvider(task.model) === "antigravity") {
            if (!cancelled && task.sandboxId) {
              await SandboxManager.connect(task.sandboxId, undefined, 1000).then((sandbox) => sandbox.destroy()).catch(() => {});
            }
            await repo.saveLog(taskId, cancellation);
          }
          await eventBus.publish(cancellation);

          return Response.json({ success: true, taskId, cancelled }, { headers: CORS_HEADERS });
        }

        // Follow-up prompt (queue during run or wake warm idle microVM)
        const promptMatch = path.match(/^\/api\/tasks\/([^/]+)\/prompt$/);
        if (promptMatch && method === "POST") {
          const taskId = promptMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }

          if (task.status !== "running" && task.status !== "waiting_input") {
            return Response.json(
              { error: `Cannot submit prompt to task in '${task.status}' state.` },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          if (resolveTaskProvider(task.model) === "grok-build" && !await grokSession(session.sub)) {
            return Response.json({ error: "Sign in to Grok Build again before continuing." }, { status: 409, headers: CORS_HEADERS });
          }
          const promptText =
            typeof body === "object" && body !== null && "prompt" in body
              ? String((body as { prompt: unknown }).prompt).trim()
              : "";
          if (!promptText) {
            return Response.json({ error: "Prompt is required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (worker) {
            const res = worker.queueFollowUp(taskId, promptText);
            if (task.review && !res.queued && res.message === "Task session is not active.") {
              return Response.json({ error: "Session ended. Send again to resume." }, { status: 409, headers: CORS_HEADERS });
            }
            if (res.queued) {
              await eventBus.publish({
                type: "prompt_queued",
                taskId,
                resumedAt: task.resumedAt,
                prompt: promptText,
                timestamp: Date.now(),
              });
            }
            return Response.json(
              { success: true, queued: res.queued, message: res.message },
              { headers: CORS_HEADERS },
            );
          }

          return Response.json({ error: "Task worker not available" }, { status: 500, headers: CORS_HEADERS });
        }

        // Finish warm idle task session cleanly
        const finishMatch = path.match(/^\/api\/tasks\/([^/]+)\/finish$/);
        if (finishMatch && method === "POST") {
          const taskId = finishMatch[1];
          if (!taskId) {
            return Response.json({ error: "Task ID required" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!session) return unauthorized(CORS_HEADERS);
          const task = await repo.getTask(taskId);
          if (!task || task.userId !== session.sub) {
            return taskNotFound(CORS_HEADERS);
          }

          if (worker) {
            const finished = worker.finishSession(taskId);
            return Response.json({ success: true, finished }, { headers: CORS_HEADERS });
          }

          return Response.json({ error: "Task worker not available" }, { status: 500, headers: CORS_HEADERS });
        }

        // GitHub OAuth initiation
        if (path === "/api/auth/github" && method === "GET") {
          const clientId = process.env.GITHUB_CLIENT_ID;
          if (!clientId) {
            return Response.json(
              {
                configured: false,
                message: "GITHUB_CLIENT_ID not configured. Configure GitHub OAuth to sign in.",
              },
              { headers: CORS_HEADERS },
            );
          }

          // Cryptographically random state, stored in a short-lived HttpOnly
          // cookie; the callback rejects the exchange unless it round-trips
          const state = randomBytes(16).toString("hex");
          // Deterministic public origin when APP_URL is set (e.g. https://app.yourdomain.com);
          // defaults to the local dashboard for development
          const clientOrigin = resolveClientOrigin();
          const redirectUri = `${clientOrigin}/api/auth/callback/github`;
          const githubAuthUrl = `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read:user,user:email&state=${state}`;

          const responseHeaders = new Headers(CORS_HEADERS);
          responseHeaders.set("Location", githubAuthUrl);
          responseHeaders.append("Set-Cookie", createOAuthStateCookie(state));
          return new Response(null, {
            status: 302,
            headers: responseHeaders,
          });
        }

        // GitHub OAuth callback
        if (path === "/api/auth/callback/github" && method === "GET") {
          const code = url.searchParams.get("code");
          const clientId = process.env.GITHUB_CLIENT_ID;
          const clientSecret = process.env.GITHUB_CLIENT_SECRET;
          // Deterministic public origin when APP_URL is set (e.g. https://app.yourdomain.com);
          // defaults to the local dashboard for development
          const clientOrigin = resolveClientOrigin();

          if (!code || !clientId || !clientSecret) {
            return Response.redirect(`${clientOrigin}/login?error=missing_oauth_code`, 302);
          }

          // Reject the exchange unless the state round-trips through GitHub and
          // matches the initiation cookie — prevents login CSRF
          const oauthState = url.searchParams.get("state")?.trim();
          const cookieState = parseCookies(req.headers.get("cookie")).cw_oauth_state?.trim();
          if (!oauthState || !cookieState || oauthState !== cookieState) {
            const responseHeaders = new Headers(CORS_HEADERS);
            responseHeaders.set("Location", `${clientOrigin}/login?error=oauth_state_mismatch`);
            responseHeaders.append("Set-Cookie", createClearOAuthStateCookie());
            return new Response(null, {
              status: 302,
              headers: responseHeaders,
            });
          }

          try {
            const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
              method: "POST",
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                client_id: clientId,
                client_secret: clientSecret,
                code,
              }),
            });
            const tokenData = (await tokenRes.json()) as { access_token?: string; error?: string };
            if (!tokenData.access_token) {
              return Response.redirect(`${clientOrigin}/login?error=${tokenData.error || "oauth_failed"}`, 302);
            }

            const userRes = await fetch("https://api.github.com/user", {
              headers: {
                Authorization: `Bearer ${tokenData.access_token}`,
                "User-Agent": "Cloud-Worker",
              },
            });
            if (!userRes.ok) return Response.redirect(`${clientOrigin}/login?error=oauth_failed`, 302);
            const ghUser = z.object({
              id: z.number().int().positive(),
              login: z.string().min(1),
              avatar_url: z.string().url(),
              email: z.string().nullish(),
            }).parse(await userRes.json());

            let primaryEmail = ghUser.email;
            if (!primaryEmail) {
              try {
                const emailsRes = await fetch("https://api.github.com/user/emails", {
                  headers: {
                    Authorization: `Bearer ${tokenData.access_token}`,
                    "User-Agent": "Cloud-Worker",
                  },
                });
                const emails = (await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
                primaryEmail = emails.find((e) => e.primary && e.verified)?.email;
              } catch {
                // Ignore email fetch failure
              }
            }

            const email = primaryEmail || `${ghUser.login}@users.noreply.github.com`;
            const userId = `usr_${ghUser.id}`;

            const existingUser =
              (await repo.getUserByGitHubId(ghUser.id)) || (await repo.getUser(userId));
            const user = await repo.upsertUser({
              id: existingUser ? existingUser.id : userId,
              githubId: ghUser.id,
              username: ghUser.login,
              email,
              avatarUrl: ghUser.avatar_url,
              defaultModel: existingUser?.defaultModel || "codex",
              defaultAuthMode: existingUser?.defaultAuthMode || "subscription",
              onboardingCompleted: existingUser?.onboardingCompleted ?? false,
            });

            const sessionToken = createSessionToken({
              sub: user.id,
              githubId: user.githubId,
              username: user.username,
              email: user.email,
              avatarUrl: user.avatarUrl,
            });

            const targetPath = "/";
            const responseHeaders = new Headers(CORS_HEADERS);
            responseHeaders.set("Location", `${clientOrigin}${targetPath}`);
            responseHeaders.append("Set-Cookie", createSessionCookie(sessionToken));
            responseHeaders.append("Set-Cookie", createClearOAuthStateCookie());
            return new Response(null, {
              status: 302,
              headers: responseHeaders,
            });
          } catch (oauthErr) {
            console.error("[server] OAuth callback error:", oauthErr);
            return Response.redirect(`${clientOrigin}/login?error=oauth_internal_error`, 302);
          }
        }

        // Current user session check
        if (path === "/api/auth/me" && method === "GET") {
          if (!session) {
            return Response.json({ user: null }, { headers: CORS_HEADERS });
          }
          let user = await repo.getUser(session.sub);
          if (!user) {
            // Restore user in-memory record if server was restarted with active JWT cookie
            let githubId = session.githubId;
            if (!githubId && session.sub.startsWith("usr_")) {
              const parsed = parseInt(session.sub.slice(4), 10);
              if (!Number.isNaN(parsed) && parsed > 0) {
                githubId = parsed;
              }
            }
            if (!githubId) {
              githubId =
                Math.abs(
                  session.username.split("").reduce((acc, c) => (acc << 5) - acc + c.charCodeAt(0), 0),
                ) || 10001;
            }
            user = await repo.upsertUser({
              id: session.sub,
              githubId,
              username: session.username,
              email: session.email,
              avatarUrl: session.avatarUrl,
              defaultModel: "codex",
              defaultAuthMode: "subscription",
              onboardingCompleted: true,
            });
          }
          return Response.json({ user }, { headers: CORS_HEADERS });
        }

        // Logout
        if (path === "/api/auth/logout" && method === "POST") {
          if (session) {
            const device = z.object({ pushEndpoint: PushEndpointSchema }).safeParse(await req.json().catch(() => null));
            if (device.success) {
              await repo.removePushSubscription(session.sub, device.data.pushEndpoint).catch(() => {
                console.warn("[push] Could not remove device subscription on sign-out");
              });
            }
            providerAuthRelay.cancelForUser(session.sub);
            claudeTerminals.release(session.sub);
          }
          return Response.json(
            { ok: true },
            {
              headers: {
                ...CORS_HEADERS,
                "Set-Cookie": createLogoutCookie(),
              },
            },
          );
        }

        // User settings & connected providers
        if (path === "/api/user/settings" && method === "GET") {
          if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401, headers: CORS_HEADERS });
          }
          const user = await repo.getUser(session.sub);
          if (!user) {
            return Response.json({ error: "User not found" }, { status: 404, headers: CORS_HEADERS });
          }
          const connectedAt = claudeTerminals.connectedAt(user.id);
          const connections = await repo.listAuthSessions(user.id);
          const grokConnected = connections.some(c => c.provider === "grok-build") && !!await grokSession(user.id);
          const configuredProviders = connections.filter(({ provider, authMode }) => {
            if (provider === "grok-build") return grokConnected;
            return provider !== "claude" || (authMode === "api_key" && !connectedAt);
          });
          if (connectedAt) {
            configuredProviders.push({ provider: "claude", authMode: "subscription", updatedAt: connectedAt });
          }
          const userInstalls = await repo.listUserInstallations(user.id);

          return Response.json(
            {
              user,
              configuredProviders,
              linkedInstallationsCount: userInstalls.length,
            },
            { headers: CORS_HEADERS },
          );
        }

        // Save user agent credentials (subscription JSON or API key)
        if (path === "/api/user/credentials" && method === "POST") {
          if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401, headers: CORS_HEADERS });
          }

          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          const parsed = SaveCredentialsInputSchema.safeParse(body);
          if (!parsed.success) {
            return Response.json(
              { error: parsed.error.issues[0]?.message ?? "Validation failed", details: parsed.error.format() },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          const { provider, authMode, credential } = parsed.data;
          if (provider !== "codex") {
            if (!loginLimiter.check(session.sub).allowed) {
              return Response.json({ error: "Too many connection attempts. Try again later." }, { status: 429, headers: CORS_HEADERS });
            }
            const result = await providerModels(provider, credential, options.fetchProviderModels);
            if ("error" in result) {
              return Response.json({ error: result.error }, { status: result.status, headers: CORS_HEADERS });
            }
            if (provider === "opencode" && options.openCodeProxy && result.models.some((m) => m.id.startsWith("opencode-go/"))) {
              const status = await options.openCodeProxy.validateKey(credential);
              if (status !== "valid") {
                const error = status === "no_plan" ? "This key needs an active OpenCode Go subscription."
                  : status === "unauthorized" ? "OpenCode rejected this API key."
                    : "Cloud Worker could not verify the OpenCode Go key. Try again later.";
                return Response.json({ error }, { status: status === "unavailable" ? 502 : 400, headers: CORS_HEADERS });
              }
            }
          }
          providerAuthRelay.cancelForUser(session.sub, provider);
          await repo.saveAuthSession(provider, credential, session.sub, authMode);
          if (provider === "claude") claudeTerminals.release(session.sub);
          await repo.updateUser(session.sub, {
            defaultModel: provider,
            defaultAuthMode: authMode,
          });

          return Response.json({ ok: true, provider, authMode }, { headers: CORS_HEADERS });
        }

        // Start interactive device/browser OAuth login flow
        if (path === "/api/auth/provider/start-login" && method === "POST") {
          if (!session) return unauthorized(CORS_HEADERS);
          let body: { provider?: string } = {};
          try {
            body = (await req.json()) as { provider?: string };
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          const provider = ConnectedProviderSchema.safeParse(body?.provider);
          if (!provider.success) {
            return Response.json({ error: "Unknown provider" }, { status: 400, headers: CORS_HEADERS });
          }

          if (!loginLimiter.check(session.sub).allowed) {
            return Response.json({ error: "Too many sign-in attempts" }, { status: 429, headers: CORS_HEADERS });
          }

          try {
            const flow = await providerAuthRelay.startLoginFlow(repo, session.sub, provider.data, options.fetchProviderModels, options.grokBuildClient);
            return Response.json({ flow: ProviderAuthFlowSchema.parse(flow) }, { headers: CORS_HEADERS });
          } catch (err) {
            console.error("[auth] Could not start provider login", err);
            return Response.json({ error: "Could not start provider login" }, { status: 500, headers: CORS_HEADERS });
          }
        }

        // Poll or check status of an interactive login flow
        const flowStatusMatch = path.match(/^\/api\/auth\/provider\/flow\/([^/]+)$/);
        if (flowStatusMatch && method === "GET") {
          const flowId = flowStatusMatch[1];
          if (!flowId) {
            return Response.json({ error: "flowId required" }, { status: 400, headers: CORS_HEADERS });
          }
          if (!session) return unauthorized(CORS_HEADERS);
          const flow = providerAuthRelay.getFlowStatus(flowId);
          if (!flow || flow.userId !== session.sub) {
            return Response.json({ error: "Flow not found" }, { status: 404, headers: CORS_HEADERS });
          }
          return Response.json({ flow: ProviderAuthFlowSchema.parse(flow) }, { headers: CORS_HEADERS });
        }

        if (path === "/api/auth/provider/terminal" && method === "POST") {
          if (!session) return unauthorized(CORS_HEADERS);
          const parsed = TerminalInputSchema.safeParse(await req.json().catch(() => null));
          if (!parsed.success) return Response.json({ error: "Invalid terminal input" }, { status: 400, headers: CORS_HEADERS });
          const ok = await providerAuthRelay.sendTerminalInput(parsed.data.flowId, session.sub, parsed.data.ciphertext)
            .catch(() => false);
          return Response.json({ ok }, { status: ok ? 200 : 404, headers: CORS_HEADERS });
        }

        // Cancel an interactive login flow
        if (path === "/api/auth/provider/cancel-flow" && method === "POST") {
          let body: { flowId?: string } = {};
          try {
            body = (await req.json()) as { flowId?: string };
          } catch {}

          if (!session) return unauthorized(CORS_HEADERS);

          if (!body.flowId) {
            return Response.json({ error: "flowId required" }, { status: 400, headers: CORS_HEADERS });
          }

          const flow = providerAuthRelay.getFlowStatus(body.flowId);
          const ok = Boolean(flow && flow.userId === session.sub) && providerAuthRelay.cancelFlow(body.flowId);
          return Response.json({ ok }, { headers: CORS_HEADERS });
        }

        // Update onboarding state
        if (path === "/api/user/onboarding" && method === "PATCH") {
          if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401, headers: CORS_HEADERS });
          }

          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          const parsed = UpdateOnboardingInputSchema.safeParse(body);
          if (!parsed.success) {
            return Response.json(
              { error: "Validation failed", details: parsed.error.format() },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          const updatedUser = await repo.updateUser(session.sub, parsed.data);
          return Response.json({ ok: true, user: updatedUser }, { headers: CORS_HEADERS });
        }

        // Legacy / direct auth session route
        if (path === "/api/auth/session" && method === "POST") {
          if (!session) return unauthorized(CORS_HEADERS);

          let body: { provider?: string; authJson?: string; userId?: string };
          try {
            body = (await req.json()) as { provider?: string; authJson?: string; userId?: string };
          } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS_HEADERS });
          }

          if (body.provider !== "codex") {
            return Response.json(
              { error: body.provider === "claude" ? "Claude requires a Claude Console API key. Add it in Settings." : "Provider must be 'codex'" },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          if (!body.authJson || typeof body.authJson !== "string" || !body.authJson.trim()) {
            return Response.json(
              { error: "authJson must be a non-empty string" },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          // Credentials are always written to the session user; never trust a client-supplied userId
          await repo.saveAuthSession(body.provider, body.authJson, session.sub);
          return Response.json({ success: true, provider: body.provider }, { headers: CORS_HEADERS });
        }

        if (path === "/api/auth/session/grok-build" && method === "DELETE") {
          if (!session) return unauthorized(CORS_HEADERS);
          providerAuthRelay.cancelForUser(session.sub, "grok-build");
          await serializeGrokWrite(session.sub, () => repo.deleteAuthSession("grok-build", session.sub));
          return Response.json({ ok: true }, { headers: CORS_HEADERS });
        }

        // Check if auth session is configured
        const authCheckMatch = path.match(/^\/api\/auth\/session\/([^/]+)$/);
        if (authCheckMatch && method === "GET") {
          const provider = ConnectedProviderSchema.safeParse(authCheckMatch[1]).data;
          if (!provider) {
            return Response.json(
              { error: "Unknown provider" },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          if (!session) return unauthorized(CORS_HEADERS);
          if (provider === "grok-build") {
            return Response.json({ provider, configured: !!await grokSession(session.sub), authMode: "subscription" },
              { headers: CORS_HEADERS });
          }
          const dbRecord = await repo.getAuthSessionRecord(provider, session.sub);
          const nativeClaude = provider === "claude" && claudeTerminals.has(session.sub);
          const subscribed = nativeClaude || (provider === "opencode" && dbRecord?.authMode === "subscription" &&
            !!parseOpenCodeSession(dbRecord.authJson));
          const keySchema = provider === "claude" ? ClaudeApiKeySchema : OpenCodeGoKeySchema;
          const hasDbSession = provider === "codex"
            ? Boolean(dbRecord?.authJson.trim())
            : dbRecord?.authMode === "api_key" && keySchema.safeParse(dbRecord.authJson).success;
          const authMode = provider !== "codex" || dbRecord?.authMode === "api_key" ? "api_key" : "subscription";

          return Response.json(
            {
              provider, configured: subscribed || hasDbSession, authMode: subscribed ? "subscription" : authMode,
            },
            { headers: CORS_HEADERS },
          );
        }

        // GitHub webhook receiver
        if ((path === "/api/webhooks/github" || path === "/api/github/webhooks") && method === "POST") {
          if (!process.env.GITHUB_WEBHOOK_SECRET) {
            return Response.json({ error: "Webhook is disabled" }, { status: 503, headers: CORS_HEADERS });
          }
          const rawBody = await req.text();
          const event = req.headers.get("x-github-event") || "unknown";
          const signature = req.headers.get("x-hub-signature-256") || undefined;
          const secret = process.env.GITHUB_WEBHOOK_SECRET;

          if (secret) {
            if (!signature) {
              return Response.json(
                { error: "Missing x-hub-signature-256 header" },
                { status: 401, headers: CORS_HEADERS },
              );
            }
            const isValid = await verify(secret, rawBody, signature);
            if (!isValid) {
              return Response.json(
                { error: "Invalid x-hub-signature-256 signature" },
                { status: 401, headers: CORS_HEADERS },
              );
            }
          }

          const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "github";
          const limitCheck = webhookLimiter.check(clientIp);
          if (!limitCheck.allowed) {
            return Response.json(
              { error: "Too many webhook requests. Please try again later." },
              {
                status: 429,
                headers: {
                  ...CORS_HEADERS,
                  "Retry-After": String(Math.ceil(Math.max(0, limitCheck.resetAtMs - Date.now()) / 1000)),
                },
              },
            );
          }

          try {
            const result = await handleGitHubWebhook({
              event,
              signature,
              rawBody,
              secret,
              repository: repo,
              taskQueue: queue,
              tokenManager,
            });
            return Response.json(result, { headers: CORS_HEADERS });
          } catch (err: unknown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (errMsg.includes("Invalid x-hub-signature-256") || errMsg.includes("Missing x-hub-signature-256")) {
              return Response.json({ error: errMsg }, { status: 401, headers: CORS_HEADERS });
            }
            console.error("[server] Webhook processing error:", err);
            return Response.json({ error: "Webhook processing failed" }, { status: 400, headers: CORS_HEADERS });
          }
        }

        // GitHub App status
        if (path === "/api/github/status" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          let appSlug = process.env.GITHUB_APP_SLUG;
          if (!appSlug && tokenManager && tokenManager.isConfigured()) {
            try {
              const octokit = tokenManager.getAppOctokit();
              const appData = await octokit.rest.apps.getAuthenticated();
              appSlug = appData?.data?.slug ?? undefined;
            } catch (err) {
              console.warn("[server] Failed to fetch app slug:", err);
            }
          }
          const resolvedSlug = appSlug || "cloud-worker-app";
          return Response.json(
            {
              configured: tokenManager?.isConfigured() ?? false,
              appId: tokenManager?.getAppId(),
              appSlug: resolvedSlug,
              installUrl: `https://github.com/apps/${resolvedSlug}/installations/new`,
            },
            { headers: CORS_HEADERS },
          );
        }

        // GitHub App setup redirect endpoint
        if (path === "/api/github/setup" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          const installationId = url.searchParams.get("installation_id");
          const setupAction = url.searchParams.get("setup_action");
          if (installationId) {
            const parsedId = parseInt(installationId, 10);
            if (!isNaN(parsedId)) {
              const owned = await ownedInstallations(session);
              if (owned.some(inst => inst.id === parsedId)) {
                await repo.linkUserInstallation(session.sub, parsedId);
              }
            }
          }
          const redirectParams = new URLSearchParams();
          redirectParams.set("step", "2");
          if (installationId) redirectParams.set("installation_id", installationId);
          if (setupAction) redirectParams.set("setup_action", setupAction);
          const appUrl = process.env.APP_URL || "http://localhost:3000";
          return Response.redirect(`${appUrl}/onboarding?${redirectParams.toString()}`, 302);
        }

        // Link GitHub App installation to current user
        if (path === "/api/github/installations/link" && method === "POST") {
          if (!session) {
            return Response.json({ error: "Unauthorized" }, { status: 401, headers: CORS_HEADERS });
          }
          let body: { installationId?: number } = {};
          try {
            body = (await req.json()) as { installationId?: number };
          } catch {
            return Response.json({ error: "Invalid JSON" }, { status: 400, headers: CORS_HEADERS });
          }
          if (!body.installationId) {
            return Response.json({ error: "installationId required" }, { status: 400, headers: CORS_HEADERS });
          }

          // Only the installation's owning GitHub account may link it; an
          // authenticated user must never be able to attach someone else's
          // installation (and through it, their repositories).
          if (!tokenManager || !tokenManager.isConfigured()) {
            return Response.json({ error: "GitHub App is not configured" }, { status: 503, headers: CORS_HEADERS });
          }
          const owned = await ownedInstallations(session);
          if (!owned.some(inst => inst.id === body.installationId)) {
            return Response.json({ error: "Installation does not belong to your account" }, { status: 403, headers: CORS_HEADERS });
          }
          await repo.linkUserInstallation(session.sub, body.installationId);
          return Response.json({ ok: true }, { headers: CORS_HEADERS });
        }

        // List GitHub App installations (session user's linked installations only)
        if (path === "/api/github/installations" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          const userInstalls = await ownedInstallations(session);
          return Response.json({ installations: userInstalls }, { headers: CORS_HEADERS });
        }

        // List accessible GitHub repositories across the session user's installations
        if (path === "/api/github/repositories" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          const requestedInstallationId = url.searchParams.get("installationId");

          let targetInstallations = await ownedInstallations(session);

          if (requestedInstallationId) {
            targetInstallations = targetInstallations.filter(
              (i) => i.id === parseInt(requestedInstallationId, 10),
            );
          }

          const repositories: Array<{
            id: number;
            owner: string;
            name: string;
            fullName: string;
            private: boolean;
            defaultBranch: string;
            htmlUrl: string;
            installationId: number;
          }> = [];

          if (tokenManager && tokenManager.isConfigured()) {
            for (const inst of targetInstallations) {
              try {
                const octokit = await tokenManager.getInstallationOctokit(inst.id);
                const repos = await octokit.paginate(octokit.rest.apps.listReposAccessibleToInstallation, {
                  per_page: 100,
                });
                for (const r of repos) {
                  repositories.push({
                    id: r.id,
                    owner: r.owner.login,
                    name: r.name,
                    fullName: r.full_name,
                    private: r.private,
                    defaultBranch: r.default_branch,
                    htmlUrl: r.html_url,
                    installationId: inst.id,
                  });
                }
              } catch (err) {
                console.warn(`[server] Failed to fetch repositories for installation ${inst.id}:`, err);
              }
            }
          }

          return Response.json({ repositories }, { headers: CORS_HEADERS });
        }

        // List real branches from GitHub for a repository
        if (path === "/api/github/branches" && method === "GET") {
          const owner = url.searchParams.get("owner");
          const repoName = url.searchParams.get("repo");
          const requestedInstallationId = url.searchParams.get("installationId");

          if (!owner || !repoName) {
            return Response.json(
              { error: "owner and repo parameters are required" },
              { status: 400, headers: CORS_HEADERS },
            );
          }

          if (!session) return unauthorized(CORS_HEADERS);

          let installationId = requestedInstallationId ? parseInt(requestedInstallationId, 10) : undefined;

          const userInstalls = await ownedInstallations(session);

          if (installationId) {
            // A client-supplied installation id must be one of the user's own;
            // otherwise this endpoint leaks branch names of other accounts'
            // private repositories.
            if (!userInstalls.some((i) => i.id === installationId)) {
              return Response.json(
                { error: "Installation not linked to your account" },
                { status: 403, headers: CORS_HEADERS },
              );
            }
          } else {
            const matchingInst = userInstalls.find(
              (i) => i.accountLogin.toLowerCase() === owner.toLowerCase(),
            );
            if (matchingInst) {
              installationId = matchingInst.id;
            }
          }

          if (tokenManager && tokenManager.isConfigured() && installationId) {
            try {
              const octokit = await tokenManager.getInstallationOctokit(installationId);
              const { data: ghBranches } = await octokit.rest.repos.listBranches({
                owner,
                repo: repoName,
                per_page: 100,
              });

              return Response.json(
                {
                  branches: ghBranches.map((b) => ({
                    name: b.name,
                    protected: b.protected,
                  })),
                },
                { headers: CORS_HEADERS },
              );
            } catch (branchErr) {
              console.warn(`[server] Failed to list branches for ${owner}/${repoName}:`, branchErr);
            }
          }

          return Response.json(
            {
              branches: [{ name: "main", protected: false }],
            },
            { headers: CORS_HEADERS },
          );
        }

        // List models filtered by agent harness
        if (path === "/api/models" && method === "GET") {
          if (!session) return unauthorized(CORS_HEADERS);
          const parsed = TaskProviderSchema.nullable().safeParse(url.searchParams.get("harness"));
          if (!parsed.success) return Response.json({ error: "Unknown provider" }, { status: 400, headers: CORS_HEADERS });
          const harness = parsed.data;
          if (harness === "grok-build") {
            const catalog = await grokCatalog(session.sub);
            return Response.json(catalog.error ? { error: catalog.error } : { models: catalog.models },
              { status: catalog.status ?? 200, headers: CORS_HEADERS });
          }
          if (harness === "opencode" || harness === "claude") {
            if (harness === "claude" && claudeTerminals.has(session.sub)) {
              return Response.json({ models: CLAUDE_CODE_MODELS }, { headers: CORS_HEADERS });
            }
            if (harness === "opencode") {
              const result = await openCodeModelsForUser(session.sub);
              return Response.json(result, { status: "error" in result ? result.status : 200, headers: CORS_HEADERS });
            }
            const record = await repo.getAuthSessionRecord(harness, session.sub);
            const key = ClaudeApiKeySchema.safeParse(record?.authJson);
            if (record?.authMode !== "api_key" || !key.success) {
              return Response.json({ models: [] }, { headers: CORS_HEADERS });
            }
            const result = await providerModels(harness, key.data, options.fetchProviderModels);
            if ("error" in result) {
              return Response.json({ error: result.error }, { status: result.status, headers: CORS_HEADERS });
            }
            return Response.json(result, { headers: CORS_HEADERS });
          }
          const authModeParam = url.searchParams.get("authMode");

          // Check if an API key is provided by the user for this harness
          let hasApiKey = authModeParam === "api_key";
          if (!hasApiKey && harness === "codex") {
            const dbRecord = await repo.getAuthSessionRecord(harness, session.sub);
            if (dbRecord?.authMode === "api_key") {
              hasApiKey = true;
            }
          }

          let models = harness
            ? AVAILABLE_MODELS.filter((m) => m.provider === harness)
            : AVAILABLE_MODELS;

          // If querying codex harness or all models, dynamically prepend detected subscription models
          if (!harness || harness === "codex") {
            try {
              const detectedCodexModels = providerAuthRelay.getAvailableCodexModels();
              if (detectedCodexModels.length > 0) {
                const detectedIds = new Set(detectedCodexModels.map((m) => m.id));
                const remaining = models.filter((m) => !detectedIds.has(m.id));
                models = [...detectedCodexModels, ...remaining];
              }
            } catch {
              // Ignore detection failure
            }
          }

          // If no API key is provided, remove API models and only show subscription models
          if (!hasApiKey) {
            models = models.filter((m) => !m.requiresApiKey);
          }

          return Response.json({ models }, { headers: CORS_HEADERS });
        }

        return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
      } catch (err) {
        // Log internally; never echo driver/paths/internal state to clients
        console.error("[server] Request handling error:", err);
        return Response.json(
          { error: "Internal server error" },
          { status: 500, headers: CORS_HEADERS },
        );
      }
    },
  };

  return standby ? standby.reload(handler) : Bun.serve(handler);
}
