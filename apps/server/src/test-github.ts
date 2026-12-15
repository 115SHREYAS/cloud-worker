import { describe, it, expect } from "bun:test";
import { sign } from "@octokit/webhooks-methods";
import { MemoryTaskRepository } from "./db/repository.ts";
import { DirectTaskQueue } from "./queue/task-queue.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { TaskWorker } from "./queue/task-worker.ts";
import { GitHubTokenManager } from "./github/token-manager.ts";
import { createPullRequest, formatPullRequestBody } from "./github/pull-request.ts";
import { handleGitHubWebhook } from "./github/webhooks.ts";
import { createServer } from "./server.ts";

describe("GitHub App Integration (Phase 5)", () => {
  it("formats pull request markdown body without prompt or git diff preview", () => {
    const body = formatPullRequestBody({
      taskId: "task-test-123",
      prompt: "Fix the race condition in the cache layer\nHandle concurrent writes",
      model: "claude-3-7-sonnet-20250219",
      workingBranch: "agent/patch-task-test-123",
      diffSummary: "+ const lock = new Mutex();\n- const lock = null;",
    });

    expect(body).toContain("## Summary");
    expect(body).not.toContain("Original User Instruction");
    expect(body).not.toContain("Git Diff Preview");
    expect(body).not.toContain("> Fix the race condition");
    expect(body).toContain("`task-test-123`");
    expect(body).toContain("`agent/patch-task-test-123`");
  });

  it("creates mock pull request when mockInDev or testing mode is active", async () => {
    const result = await createPullRequest({
      owner: "cloud-worker-org",
      repo: "test-repository",
      branch: "agent/patch-abc",
      baseBranch: "main",
      title: "feat: add caching layer",
      body: "Test PR body",
      mockInDev: true,
    });

    expect(result.pullRequestNumber).toBeGreaterThan(0);
    expect(result.pullRequestUrl).toContain("https://github.com/cloud-worker-org/test-repository/pull/");
    expect(result.state).toBe("open");
  });

  it("manages token manager lifecycle and caching", async () => {
    const originalAppId = process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_ID;
    const manager = new GitHubTokenManager();
    expect(manager.isConfigured()).toBe(false);
    if (originalAppId) {
      process.env.GITHUB_APP_ID = originalAppId;
    }

    await expect(manager.getInstallationToken(12345)).rejects.toThrow("GitHub App is not configured");
  });

  it("handles webhook signature verification and installation events", async () => {
    const repo = new MemoryTaskRepository();
    const queue = { enqueue: async () => {}, cancel: async () => false, close: async () => {} };

    const secret = "test-webhook-secret-123";

    // 1. Rejects tampered or unsigned payload
    const pingPayload = JSON.stringify({ zen: "Responsive is better than fast." });
    expect(
      handleGitHubWebhook({
        event: "ping",
        signature: "sha256=invalid-signature",
        rawBody: pingPayload,
        secret,
        repository: repo,
      }),
    ).rejects.toThrow("Invalid x-hub-signature-256 signature");

    // 2. Accepts validly signed ping
    const validPingSig = await sign(secret, pingPayload);
    const pingResult = await handleGitHubWebhook({
      event: "ping",
      signature: validPingSig,
      rawBody: pingPayload,
      secret,
      repository: repo,
    });
    expect(pingResult.handled).toBe(true);
    expect(pingResult.action).toBe("ping");

    // 3. Handles installation.created
    const installPayload = JSON.stringify({
      action: "created",
      installation: {
        id: 778899,
        account: {
          login: "octocat-org",
          type: "Organization",
        },
        repository_selection: "selected",
        app_slug: "cloud-worker-agent",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    const installSig = await sign(secret, installPayload);
    const installResult = await handleGitHubWebhook({
      event: "installation",
      signature: installSig,
      rawBody: installPayload,
      secret,
      repository: repo,
    });
    expect(installResult.handled).toBe(true);
    expect(installResult.action).toBe("installation.created");

    // Verify saved in repository
    const savedInstall = await repo.getInstallation(778899);
    expect(savedInstall).not.toBeNull();
    expect(savedInstall?.accountLogin).toBe("octocat-org");
    expect(savedInstall?.accountType).toBe("Organization");

    await repo.upsertUser({
      id: "usr_42", githubId: 42, username: "contributor", email: "dev@example.com",
      avatarUrl: "", defaultModel: "codex", defaultAuthMode: "subscription", onboardingCompleted: true,
    });
    let permission = "write";
    const tokenManager = {
      isConfigured: () => true,
      getInstallationOctokit: async () => ({ rest: {
        repos: { getCollaboratorPermissionLevel: async () => ({ data: { user: { id: 42 }, permission } }) },
        issues: { createComment: async () => ({}) },
      } }),
    } as unknown as GitHubTokenManager;
    // 4. Handles authorized issue_comment trigger
    const commentPayload = JSON.stringify({
      action: "created",
      sender: { id: 42 },
      issue: {
        number: 42,
        title: "Bug in parser",
      },
      comment: {
        body: "@cloud-worker fix the JSON parsing error in parser.ts",
        author_association: "OWNER",
      },
      repository: {
        name: "cloud-app",
        owner: { login: "octocat-org" },
        default_branch: "main",
      },
      installation: { id: 778899 },
    });
    const commentSig = await sign(secret, commentPayload);
    const commentResult = await handleGitHubWebhook({
      event: "issue_comment",
      signature: commentSig,
      rawBody: commentPayload,
      secret,
      repository: repo,
      taskQueue: queue,
      tokenManager,
    });

    expect(commentResult.handled).toBe(true);
    expect(commentResult.action).toBe("issue_comment.dispatched");
    expect(commentResult.taskId).toBeDefined();

    if (commentResult.taskId) {
      const createdTask = await repo.getTask(commentResult.taskId);
      expect(createdTask).not.toBeNull();
      expect(createdTask?.repo.owner).toBe("octocat-org");
      expect(createdTask?.repo.repo).toBe("cloud-app");
      expect(createdTask?.prompt).toContain("fix the JSON parsing error in parser.ts");
    }

    // 4b. A mention inherits the commenter's provider for task-scoped sign-in.
    await repo.updateUser("usr_42", { defaultModel: "antigravity" });
    const appSlugCommentPayload = JSON.stringify({
      action: "created",
      sender: { id: 42 },
      issue: { number: 43, title: "Refactor auth" },
      comment: {
        body: "@cloud-worker-app: refactor the jwt verification to support public keys",
        author_association: "COLLABORATOR",
      },
      repository: { name: "cloud-app", owner: { login: "octocat-org" }, default_branch: "main" },
      installation: { id: 778899 },
    });
    const appSlugCommentSig = await sign(secret, appSlugCommentPayload);
    const appSlugResult = await handleGitHubWebhook({
      event: "issue_comment",
      signature: appSlugCommentSig,
      rawBody: appSlugCommentPayload,
      secret,
      repository: repo,
      taskQueue: queue,
      tokenManager,
    });
    expect(appSlugResult.handled).toBe(true);
    expect(appSlugResult.action).toBe("issue_comment.dispatched");
    expect(await repo.getTask(appSlugResult.taskId!)).toMatchObject({
      userId: "usr_42", model: "antigravity", harness: "antigravity",
    });

    permission = "read";
    const readOnlyResult = await handleGitHubWebhook({
      event: "issue_comment", signature: appSlugCommentSig, rawBody: appSlugCommentPayload,
      secret, repository: repo, taskQueue: queue, tokenManager,
    });
    expect(readOnlyResult.action).toBe("issue_comment.unauthorized");

    // 5. Rejects unauthorized commenter
    const unauthorizedPayload = JSON.stringify({
      action: "created",
      sender: { id: 42 },
      issue: { number: 42 },
      comment: {
        body: "@cloud-worker fix this test",
        author_association: "NONE",
      },
      repository: { name: "cloud-app", owner: { login: "octocat-org" } },
      installation: { id: 778899 },
    });
    const unauthorizedSig = await sign(secret, unauthorizedPayload);
    const unauthorizedResult = await handleGitHubWebhook({
      event: "issue_comment",
      signature: unauthorizedSig,
      rawBody: unauthorizedPayload,
      secret,
      repository: repo,
      taskQueue: queue,
      tokenManager,
    });
    expect(unauthorizedResult.action).toBe("issue_comment.unauthorized");

    // 6. Ignores bot comments
    const botPayload = JSON.stringify({
      action: "created",
      sender: { type: "Bot" },
      issue: { number: 42 },
      comment: {
        body: "@cloud-worker fix this test",
        user: { type: "Bot" },
      },
    });
    const botSig = await sign(secret, botPayload);
    const botResult = await handleGitHubWebhook({
      event: "issue_comment",
      signature: botSig,
      rawBody: botPayload,
      secret,
      repository: repo,
      taskQueue: queue,
      tokenManager,
    });
    expect(botResult.action).toBe("issue_comment.bot_ignored");


    // 5. Handles installation.deleted
    const deletePayload = JSON.stringify({
      action: "deleted",
      installation: { id: 778899 },
    });
    const deleteSig = await sign(secret, deletePayload);
    await handleGitHubWebhook({
      event: "installation",
      signature: deleteSig,
      rawBody: deletePayload,
      secret,
      repository: repo,
    });

    const deleted = await repo.getInstallation(778899);
    expect(deleted).toBeNull();
  });

  it("serves GitHub API endpoints via Bun server", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);

    // Pre-populate an installation
    await repo.saveInstallation({
      id: 554433,
      accountLogin: "acme-test",
      accountType: "User",
      repositorySelection: "all",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const server = createServer({
      port: 0, // OS assigns available ephemeral port
      repo,
      eventBus,
      queue,
    });

    const baseUrl = `http://localhost:${server.port}`;

    try {
      for (const path of ["status", "installations", "repositories", "setup"]) {
        const res = await fetch(`${baseUrl}/api/github/${path}`, { redirect: "manual" });
        expect(res.status).toBe(401);
      }
    } finally {
      server.stop();
    }
  });
});
