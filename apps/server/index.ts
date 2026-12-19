import { loadConfig } from "./src/config/env.ts";
import { createTaskRepository } from "./src/db/index.ts";
import { connectForStartup } from "./src/db/startup.ts";
import { createEventBus } from "./src/events/index.ts";
import { TaskWorker, createTaskQueue, SandboxScavenger } from "./src/queue/index.ts";
import { createServer, serveDatabaseUnavailable } from "./src/server.ts";
import { GitHubTokenManager, syncGitHubInstallations } from "./src/github/index.ts";
import { OpenCodeInferenceProxy } from "./src/auth/opencode-inference-proxy.ts";
import { ClaudeInferenceProxy } from "./src/auth/claude-inference-proxy.ts";
import { TaskPush, withTaskPush } from "./src/task-push.ts";

async function bootstrap() {
  console.log("Starting Cloud Worker Control Plane...");

  // 1. Load and validate environment configuration
  const config = loadConfig();

  // 2. Keep the API and workers gated on a usable database.
  let standby: Bun.Server<undefined> | undefined;
  const repo = await connectForStartup(
    () => createTaskRepository(config.DATABASE_URL),
    async (delayMs) => {
      standby ??= serveDatabaseUnavailable(config.PORT);
      await Bun.sleep(delayMs);
    },
  );

  // 3. Initialize real-time event bus (Redis Pub/Sub or Memory fallback)
  const bus = await createEventBus(config.REDIS_URL);
  const { WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey, WEB_PUSH_SUBJECT: subject } = config;
  const taskPush = publicKey && privateKey && subject ? new TaskPush(repo, { publicKey, privateKey, subject }) : undefined;
  const eventBus = taskPush ? withTaskPush(bus, taskPush) : bus;

  // 4. Initialize GitHub App token manager
  const tokenManager = new GitHubTokenManager();
  if (tokenManager.isConfigured()) {
    console.log(`[github] GitHub App configured (App ID: ${tokenManager.getAppId()})`);
    syncGitHubInstallations(repo, tokenManager).catch((err) => {
      console.warn("[github] Startup installation sync failed:", err);
    });
  } else {
    console.log("[github] GitHub App not configured. Private repositories and pull requests are disabled.");
  }

  // 5. Initialize task worker with hard timeout guard and BullMQ/Direct queue
  const proxyUrl = config.CLAUDE_PROXY_URL ?? config.APP_URL;
  const proxyOrigin = proxyUrl ? URL.parse(proxyUrl) : null;
  const claudeProxy = proxyOrigin?.protocol === "https:" ? new ClaudeInferenceProxy(proxyOrigin) : undefined;
  const openCodeUrl = config.OPENCODE_PROXY_URL ?? proxyUrl;
  const openCodeOrigin = openCodeUrl ? URL.parse(openCodeUrl) : null;
  const openCode = openCodeOrigin?.protocol === "https:" && config.OPENCODE_E2B_TEMPLATE
    ? { proxy: new OpenCodeInferenceProxy(openCodeOrigin), template: config.OPENCODE_E2B_TEMPLATE }
    : undefined;
  const worker = new TaskWorker(
    repo,
    eventBus,
    tokenManager,
    config.MAX_TASK_DURATION_MS,
    config.E2B_API_KEY,
    claudeProxy,
    openCode,
    config.GROK_BUILD_E2B_TEMPLATE,
  );
  const taskQueue = await createTaskQueue(worker, config.REDIS_URL);

  // 6. Initialize and start orphan sandbox scavenger
  const scavenger = new SandboxScavenger({
    repo,
    eventBus,
    maxTaskDurationMs: config.MAX_TASK_DURATION_MS,
    apiKey: config.E2B_API_KEY,
  });
  scavenger.start();
  const queue = scavenger.watch(taskQueue);

  // 7. Start HTTP and SSE server
  const server = createServer({
    port: config.PORT,
    repo,
    eventBus,
    queue,
    worker,
    tokenManager,
    claudeProxy,
    openCodeProxy: openCode?.proxy,
    taskPush,
  }, standby);

  console.log(`Cloud Worker API listening at http://localhost:${server.port}`);

  // 8. Graceful shutdown handler
  const shutdown = async () => {
    console.log("\nShutting down Cloud Worker server...");
    scavenger.stop();
    server.stop();
    await queue.close();
    await eventBus.close();
    await repo.close();
    console.log("Server shutdown complete.");
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.on("unhandledRejection", (reason) => {
    console.error("[server] Unhandled Promise Rejection:", reason);
  });

  process.on("uncaughtException", (err) => {
    console.error("[server] Uncaught Exception:", err);
  });
}

bootstrap().catch((err) => {
  console.error("Fatal error during server startup:", err);
  process.exit(1);
});
