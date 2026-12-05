import { loadConfig } from "./src/config/env.ts";
import { createTaskRepository } from "./src/db/index.ts";
import { createEventBus } from "./src/events/index.ts";
import { TaskWorker, createTaskQueue, SandboxScavenger } from "./src/queue/index.ts";
import { createServer } from "./src/server.ts";
import { GitHubTokenManager, syncGitHubInstallations } from "./src/github/index.ts";
import { ClaudeInferenceProxy } from "./src/auth/claude-inference-proxy.ts";

async function bootstrap() {
  console.log("Starting Cloud Worker Control Plane...");

  // 1. Load and validate environment configuration
  const config = loadConfig();

  // 2. Initialize database layer (PostgreSQL or Memory fallback)
  const repo = await createTaskRepository(config.DATABASE_URL);

  // 3. Initialize real-time event bus (Redis Pub/Sub or Memory fallback)
  const eventBus = await createEventBus(config.REDIS_URL);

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
  const worker = new TaskWorker(
    repo,
    eventBus,
    tokenManager,
    config.MAX_TASK_DURATION_MS,
    config.E2B_API_KEY,
    claudeProxy,
    config.OPENCODE_E2B_TEMPLATE,
  );
  const queue = await createTaskQueue(worker, config.REDIS_URL);

  // 6. Initialize and start orphan sandbox scavenger
  const scavenger = new SandboxScavenger({
    repo,
    eventBus,
    maxTaskDurationMs: config.MAX_TASK_DURATION_MS,
    apiKey: config.E2B_API_KEY,
  });
  scavenger.start();

  // 7. Start HTTP and SSE server
  const server = createServer({
    port: config.PORT,
    repo,
    eventBus,
    queue,
    worker,
    tokenManager,
    claudeProxy,
    enableOpenCodeSample: config.ENABLE_OPENCODE_SAMPLE,
  });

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
