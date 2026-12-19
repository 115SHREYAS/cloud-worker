import { expect, test } from "bun:test";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { createSessionToken } from "./security/session.ts";
import { createServer } from "./server.ts";

test("only the signed-in owner can list, dispatch and disconnect Grok Build", async () => {
  const repo = new MemoryTaskRepository();
  const user = { id: "owner", username: "owner", githubId: 41, email: "user@example.org", avatarUrl: "" };
  await repo.upsertUser({ ...user, defaultModel: "codex", defaultAuthMode: "subscription", onboardingCompleted: true });
  const grant = { apiKey: "sdk-private-credential", apiKeyExpiresAtMs: Date.now() + 60000 };
  const jobs: string[] = [];
  let offline = false;
  const cancelled = Promise.withResolvers<void>();
  const server = createServer({
    port: 0, repo, eventBus: new MemoryEventBus(),
    queue: { enqueue: async id => { jobs.push(id); }, cancel: async () => false, close: async () => {} },
    grokBuildClient: {
      auth: { login: async opts => {
        opts.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
        opts.onLoginUrl?.("https://cursor.com/loginDeepControl?fixture=1");
        return grant;
      } },
      models: { list: async ({ apiKey }) => {
        if (offline || apiKey !== grant.apiKey) throw new Error(apiKey);
        return [{ id: "composer-2.5", displayName: "Composer 2.5" }, { id: "third-party", displayName: "Other" }];
      } },
    },
  });
  async function call(route: string, body?: unknown, sub = user.id, method = body ? "POST" : "GET") {
    const response = await fetch("http://localhost:" + server.port + "/api/" + route, {
      method, headers: { Authorization: "Bearer " + createSessionToken({ ...user, sub }), "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    expect(text).not.toContain(grant.apiKey);
    return { status: response.status, json: JSON.parse(text) };
  }
  const provider = "grok-build";
  const session = "auth/session/" + provider;
  const catalog = "models?harness=" + provider;
  const task = { repo: { owner: "dev", repo: "repo" }, prompt: "Fix the test", harness: provider, model: "grok-build/composer-2.5" };
  try {
    expect((await call("tasks", task)).status).toBe(409);
    expect((await call("user/credentials", { provider, authMode: "subscription", credential: "pasted" })).status).toBe(400);
    const { json } = await call("auth/provider/start-login", { provider });
    const flow = "auth/provider/flow/" + json.flow.id;
    expect((await call(flow, undefined, "other")).status).toBe(404);
    expect((await call(flow)).json.flow.phase).toBe("succeeded");
    expect((await call(session)).json).toEqual({ provider, authMode: "subscription", configured: true });
    expect((await call(catalog, undefined, "other")).status).toBe(409);
    expect((await call(catalog)).json.models.map((m: { id: string }) => m.id)).toEqual([task.model]);
    expect((await call("tasks", { ...task, model: "grok-build/third-party" })).status).toBe(400);
    offline = true;
    expect((await call("tasks", task)).status).toBe(502);
    offline = false;
    const created = await call("tasks", task);
    expect(created.status).toBe(201);
    expect(jobs).toEqual([created.json.task.id]);
    expect(await repo.getTask(jobs[0]!)).toMatchObject({ userId: user.id, model: task.model });
    await call(session, undefined, "other", "DELETE");
    expect((await call(session)).json.configured).toBe(true);
    // Hold a reconnect in the database while the owner disconnects.
    const save = repo.saveAuthSession.bind(repo);
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    repo.saveAuthSession = async (...args) => {
      writing.resolve();
      await release.promise;
      await save(...args);
    };
    await call("auth/provider/start-login", { provider });
    await writing.promise;
    const disconnect = call(session, undefined, user.id, "DELETE");
    await cancelled.promise;
    release.resolve();
    expect((await disconnect).status).toBe(200);
    expect((await call(session)).json.configured).toBe(false);
    expect(await repo.getAuthSession(provider, user.id)).toBeNull();
    expect((await call("tasks", task)).status).toBe(409);
    await repo.saveAuthSession(provider, JSON.stringify({ ...grant, apiKeyExpiresAtMs: 1 }), user.id);
    expect((await call("user/settings")).json.configuredProviders).toEqual([]);
    expect((await call(session)).json.configured).toBe(false);
  } finally {
    server.stop(true);
  }
});
