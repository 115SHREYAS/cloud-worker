import { describe, it, expect } from "bun:test";
import { encryptCredential, decryptCredential } from "./security/crypto.ts";
import { createSessionToken, verifySessionToken, createSessionCookie, parseCookies } from "./security/session.ts";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { DirectTaskQueue } from "./queue/task-queue.ts";
import { TaskWorker } from "./queue/task-worker.ts";
import { createServer } from "./server.ts";

describe("User Authentication & Onboarding Controls", () => {
  it("encrypts and decrypts credentials with AES-256-GCM integrity checks", () => {
    const secretApiKey = "sk-proj-super-secret-openai-api-key-12345678";
    const encrypted = encryptCredential(secretApiKey);

    expect(encrypted.cipherText).not.toBe(secretApiKey);
    expect(encrypted.iv).toBeDefined();
    expect(encrypted.tag).toBeDefined();

    const decrypted = decryptCredential(encrypted);
    expect(decrypted).toBe(secretApiKey);

    // Tampered ciphertext must throw on authentication tag check
    const tampered = {
      ...encrypted,
      cipherText: encrypted.cipherText.slice(0, -2) + "00",
    };
    expect(() => decryptCredential(tampered)).toThrow();
  });

  it("creates, verifies, and parses signed session tokens and cookies", () => {
    const payload = {
      sub: "usr_998877",
      username: "alex-developer",
      email: "alex@example.com",
      avatarUrl: "https://github.com/alex.png",
    };

    const token = createSessionToken(payload, "test-secret-32-character-length!!", 3600);
    const verified = verifySessionToken(token, "test-secret-32-character-length!!");

    expect(verified).not.toBeNull();
    expect(verified?.sub).toBe("usr_998877");
    expect(verified?.username).toBe("alex-developer");

    // Cookie serialization
    const cookieHeader = createSessionCookie(token, 3600, false);
    expect(cookieHeader).toContain("cw_session=");
    expect(cookieHeader).toContain("HttpOnly");

    const parsed = parseCookies(cookieHeader);
    expect(parsed.cw_session).toBe(token);
  });

  it("scopes tasks per user in repository", async () => {
    const repo = new MemoryTaskRepository();

    // Create tasks for User 1
    await repo.createTask(
      "task-u1",
      { repo: { owner: "u1", repo: "repo1", branch: "main" }, prompt: "p1", model: "codex" },
      "patch-1",
      "usr_1",
    );

    // Create tasks for User 2
    await repo.createTask(
      "task-u2",
      { repo: { owner: "u2", repo: "repo2", branch: "main" }, prompt: "p2", model: "codex" },
      "patch-2",
      "usr_2",
    );

    // User 1 only sees their tasks
    const u1Tasks = await repo.listTasks(50, "usr_1");
    expect(u1Tasks.length).toBe(1);
    expect(u1Tasks[0]?.id).toBe("task-u1");

    // User 2 only sees their tasks
    const u2Tasks = await repo.listTasks(50, "usr_2");
    expect(u2Tasks.length).toBe(1);
    expect(u2Tasks[0]?.id).toBe("task-u2");
  });

  it("manages user onboarding lifecycle and credential saving via HTTP API", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);

    const server = createServer({
      port: 0,
      repo,
      eventBus,
      queue,
    });

    const baseUrl = `http://localhost:${server.port}`;

    try {
      const identity = { sub: "usr_123", githubId: 123, username: "testuser", email: "test@example.com", avatarUrl: "https://example.com/avatar" };
      const authHeaders = {
        Authorization: `Bearer ${createSessionToken(identity)}`,
        "Content-Type": "application/json",
      };

      // 2. Check /api/auth/me
      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: authHeaders });
      expect(meRes.status).toBe(200);
      const meData = (await meRes.json()) as { user: { username: string } };
      expect(meData.user.username).toBe("testuser");

      // 3. Save agent credentials
      const credRes = await fetch(`${baseUrl}/api/user/credentials`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          provider: "codex",
          authMode: "subscription",
          credential: '{"tokens":{"access_token":"mock_access_token"}}',
        }),
      });
      expect(credRes.status).toBe(200);

      const otherIdentity = { ...identity, sub: "usr_456", githubId: 456, username: "second-user" };
      const otherHeaders = { ...authHeaders, Authorization: `Bearer ${createSessionToken(otherIdentity)}` };
      const otherStatus = await fetch(`${baseUrl}/api/auth/session/codex`, { headers: otherHeaders });
      expect(await otherStatus.json()).toMatchObject({ configured: false });
      const otherWrite = await fetch(`${baseUrl}/api/auth/session`, {
        method: "POST", headers: otherHeaders,
        body: JSON.stringify({ provider: "codex", userId: identity.sub, authJson: "second-user-credential" }),
      });
      expect(otherWrite.status).toBe(200);
      expect(await repo.getAuthSession("codex", identity.sub)).toContain("mock_access_token");
      expect(await repo.getAuthSession("codex", otherIdentity.sub)).toBe("second-user-credential");
      const ownStatus = await fetch(`${baseUrl}/api/auth/session/codex`, { headers: authHeaders });
      expect(await ownStatus.json()).toEqual({ provider: "codex", configured: true, authMode: "subscription" });

      // 4. Update onboarding progress
      const onboardingRes = await fetch(`${baseUrl}/api/user/onboarding`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          onboardingCompleted: true,
          defaultModel: "codex",
          defaultAuthMode: "subscription",
        }),
      });
      expect(onboardingRes.status).toBe(200);
      const onboardingData = (await onboardingRes.json()) as { ok: boolean; user: { onboardingCompleted: boolean } };
      expect(onboardingData.user.onboardingCompleted).toBe(true);

      // 5. Get user settings
      const settingsRes = await fetch(`${baseUrl}/api/user/settings`, { headers: authHeaders });
      expect(settingsRes.status).toBe(200);
      const settingsData = (await settingsRes.json()) as {
        user: { onboardingCompleted: boolean };
        configuredProviders: Array<{ provider: string; authMode: string }>;
      };
      expect(settingsData.user.onboardingCompleted).toBe(true);
      expect(settingsData.configuredProviders.length).toBeGreaterThanOrEqual(1);
      expect(settingsData.configuredProviders.some((p) => p.provider === "codex")).toBe(true);
    } finally {
      server.stop();
    }
  });

  it("requires a Claude Console key for hosted Claude tasks and retires legacy login routes", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const server = createServer({ port: 0, repo, eventBus, queue: new DirectTaskQueue(worker) });
    const identity = {
      sub: "usr_claude", githubId: 321, username: "claude-user",
      email: "claude@example.com", avatarUrl: "https://example.com/claude",
    };
    const headers = {
      Authorization: `Bearer ${createSessionToken(identity)}`,
      "Content-Type": "application/json",
    };
    const baseUrl = `http://localhost:${server.port}`;
    const post = (path: string, body: object) => fetch(`${baseUrl}${path}`, {
      method: "POST", headers, body: JSON.stringify(body),
    });
    const status = async () => (await fetch(`${baseUrl}/api/auth/session/claude`, { headers })).json();
    try {
      await fetch(`${baseUrl}/api/auth/me`, { headers });
      await repo.saveAuthSession("claude", "legacy-credential", identity.sub, "subscription");
      expect(await status()).toMatchObject({ configured: false, authMode: "api_key" });

      expect((await post("/api/auth/provider/start-login", { provider: "claude" })).status).toBe(400);
      expect((await post("/api/auth/session", { provider: "claude", authJson: "legacy-credential" })).status).toBe(400);
      for (const authMode of ["subscription", "api_key"]) {
        expect((await post("/api/user/credentials", {
          provider: "claude", authMode, credential: "sk-ant-oat01-example",
        })).status).toBe(400);
      }

      const taskId = "task-legacy-claude";
      await repo.createTask(taskId, {
        repo: { owner: "owner", repo: "repo", branch: "main" },
        prompt: "Test the Claude credential", model: "claude-3-7-sonnet-20250219",
      }, "patch-claude", identity.sub);
      await worker.processTask(taskId);
      expect(await repo.getTask(taskId)).toMatchObject({
        status: "failed", error: expect.stringContaining("Claude Console API key"),
      });

      expect((await post("/api/user/credentials", {
        provider: "claude", authMode: "api_key", credential: "sk-ant-api03-test-key",
      })).status).toBe(200);
      expect(await status()).toMatchObject({ configured: true, authMode: "api_key" });
      expect(await repo.getAuthSession("claude", identity.sub)).toBe("sk-ant-api03-test-key");
    } finally {
      server.stop();
    }
  });

  it("persists refreshed credentials under the owning user without clobbering the shared default account", async () => {
    const repo = new MemoryTaskRepository();

    await repo.saveAuthSession("codex", '{"token":"operator-default"}', "default", "subscription");
    await repo.saveAuthSession("codex", '{"token":"user-a-original"}', "usr_a", "subscription");

    // Simulates the worker persisting a CLI-refreshed token for user A's task:
    // an explicit owner attribution must never touch another user's row.
    await repo.saveAuthSession("codex", '{"token":"user-a-refreshed"}', "usr_a", "subscription");

    const userA = await repo.getAuthSessionRecord("codex", "usr_a");
    const sharedDefault = await repo.getAuthSessionRecord("codex", "default");

    expect(userA?.authJson).toContain("user-a-refreshed");
    expect(sharedDefault?.authJson).toContain("operator-default");
    expect(sharedDefault?.authJson).not.toContain("user-a-refreshed");
  });

  it("builds the GitHub OAuth redirect from APP_URL when set", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);
    const server = createServer({ port: 0, repo, eventBus, queue });
    const baseUrl = `http://localhost:${server.port}`;

    const previousAppUrl = process.env.APP_URL;
    const previousClientId = process.env.GITHUB_CLIENT_ID;
    process.env.APP_URL = "https://app.example.com/";
    process.env.GITHUB_CLIENT_ID = "test-client-id";

    try {
      const res = await fetch(`${baseUrl}/api/auth/github`, { redirect: "manual" });
      expect(res.status).toBe(302);
      const location = res.headers.get("location") ?? "";
      expect(location.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
      const redirectUri = decodeURIComponent(location.split("redirect_uri=")[1]?.split("&")[0] ?? "");
      expect(redirectUri).toBe("https://app.example.com/api/auth/callback/github");
    } finally {
      if (previousAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = previousAppUrl;
      if (previousClientId === undefined) delete process.env.GITHUB_CLIENT_ID;
      else process.env.GITHUB_CLIENT_ID = previousClientId;
      server.stop();
    }
  });

  it("removes dev login in development deployments", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);

    const server = createServer({
      port: 0,
      repo,
      eventBus,
      queue,
    });

    const baseUrl = `http://localhost:${server.port}`;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";

    try {
      const res = await fetch(`${baseUrl}/api/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "attacker", email: "attacker@example.com" }),
      });
      expect(res.status).toBe(404);

    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      server.stop();
    }
  });

  it("removes host credential detection and import in development", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);

    const server = createServer({
      port: 0,
      repo,
      eventBus,
      queue,
    });

    const baseUrl = `http://localhost:${server.port}`;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";

    try {
      // Host credential state and host credential import must not exist in
      // production: they would hand any tenant the operator's CLI credentials.
      const detectRes = await fetch(`${baseUrl}/api/auth/provider/detect`);
      expect(detectRes.status).toBe(404);

      const importRes = await fetch(`${baseUrl}/api/auth/provider/import-local`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "codex" }),
      });
      expect(importRes.status).toBe(404);
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
      server.stop();
    }
  });

  it("emits distinct Set-Cookie headers on successful OAuth callback", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const worker = new TaskWorker(repo, eventBus);
    const queue = new DirectTaskQueue(worker);
    const server = createServer({ port: 0, repo, eventBus, queue });
    const baseUrl = `http://localhost:${server.port}`;

    const prevClientId = process.env.GITHUB_CLIENT_ID;
    const prevClientSecret = process.env.GITHUB_CLIENT_SECRET;
    process.env.GITHUB_CLIENT_ID = "test-client-id";
    process.env.GITHUB_CLIENT_SECRET = "test-client-secret";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes("github.com/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_mock_token_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.includes("api.github.com/user/emails")) {
        return new Response(JSON.stringify([{ email: "test@example.com", primary: true, verified: true }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (urlStr.includes("api.github.com/user")) {
        return new Response(
          JSON.stringify({ id: 12345, login: "testuser", avatar_url: "https://github.com/test.png" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const state = "valid-test-state-123";
      const callbackRes = await originalFetch(
        `${baseUrl}/api/auth/callback/github?code=valid-code&state=${state}`,
        {
          redirect: "manual",
          headers: {
            cookie: `cw_oauth_state=${state}`,
          },
        },
      );

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get("location")).toBe(`${(process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "")}/`);

      const setCookies = callbackRes.headers.getSetCookie?.() ?? [];
      expect(setCookies.length).toBe(2);

      const sessionCookie = setCookies.find((c) => c.startsWith("cw_session="));
      const clearStateCookie = setCookies.find((c) => c.startsWith("cw_oauth_state="));

      expect(sessionCookie).toBeDefined();
      expect(sessionCookie).not.toContain("Max-Age=0");
      expect(sessionCookie).toContain("HttpOnly");

      expect(clearStateCookie).toBeDefined();
      expect(clearStateCookie).toContain("Max-Age=0");
    } finally {
      globalThis.fetch = originalFetch;
      if (prevClientId === undefined) delete process.env.GITHUB_CLIENT_ID;
      else process.env.GITHUB_CLIENT_ID = prevClientId;
      if (prevClientSecret === undefined) delete process.env.GITHUB_CLIENT_SECRET;
      else process.env.GITHUB_CLIENT_SECRET = prevClientSecret;
      server.stop();
    }
  });
});
