import { describe, expect, test } from "bun:test";
import { MemoryTaskRepository } from "../db/repository.ts";
import { MemoryEventBus } from "../events/event-bus.ts";
import { DirectTaskQueue } from "../queue/task-queue.ts";
import { TaskWorker } from "../queue/task-worker.ts";
import { createSessionToken } from "../security/session.ts";
import { createServer } from "../server.ts";
import { openCodeAccess, parseOpenCodeSession } from "./opencode-session.ts";
import { ClaudeInferenceProxy } from "./claude-inference-proxy.ts";
import { ClaudeTerminals } from "./claude-terminal.ts";
import { ProviderAuthFlowSchema } from "@cloud-worker/shared";
import { z } from "zod";

const flowResponse = z.object({ flow: ProviderAuthFlowSchema });
const grant = {
  user_code: "ABCD-EFGH", device_code: "private-grant", interval: 1, expires_in: 600,
  verification_uri_complete: "https://opencode.ai/console/device?user_code=ABCD-EFGH",
};
const tokens = { access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, org_id: "workspace" };
const model = { type: "chat", id: "glm-5.3", name: "GLM", capabilities: { tools: { supported: true } } };
const workspace = { models: { glm: model } };

describe("Claude Code subscription", () => {
  test("reserves the unmodified CLI's sandbox for one task without saving Claude credentials", async () => {
    const repo = new MemoryTaskRepository();
    await repo.upsertUser({
      id: "owner", githubId: 42, username: "user", avatarUrl: "https://example.com", email: "user@example.com",
      defaultModel: "codex", defaultAuthMode: "subscription", onboardingCompleted: true,
    });
    let ttl = 0;
    const vm = {
      isDestroyed: false, destroy: async () => { vm.isDestroyed = true; },
      setTimeout: async (ms: number) => { ttl = ms; },
      exec: async (command: string) => {
        expect(command).toContain("claude auth status");
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const terminals = new ClaudeTerminals(async () => vm, async (_, emit) => {
      emit('{"key":"public","url":"https://claude.ai/');
      emit('oauth/authorize?example"}\n');
      return { sendStdin: async () => {}, wait: async () => ({ exitCode: 0 }) };
    });
    const flow = ProviderAuthFlowSchema.parse({
      id: crypto.randomUUID(), provider: "claude", userId: "owner", phase: "starting",
      createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    });
    await terminals.login(repo, flow, new AbortController().signal, () => {});
    expect(flow.phase).toBe("succeeded");
    expect(await repo.getAuthSession("claude", "owner")).toBeNull();
    expect(await repo.getUser("owner")).toMatchObject({ defaultModel: "claude-code/sonnet", defaultAuthMode: "subscription" });
    expect(ttl).toBeGreaterThanOrEqual(600_000);
    expect(terminals.claim("other")).toBeNull();
    expect(terminals.claim("owner")?.vm).toBe(vm);
    expect(terminals.claim("owner")).toBeNull();
    expect(vm.isDestroyed).toBe(false);
  });
});

function headers(sub: string) {
  const token = createSessionToken({ sub, username: sub, githubId: 42, email: "user@example.com", avatarUrl: "https://example.com" });
  return { Authorization: "Bearer " + token, "Content-Type": "application/json" };
}

describe("OpenCode Go subscription", () => {
  test("approves only the owning user, keeps grants private and only lists Go models", async () => {
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const server = createServer({
      port: 0, repo, eventBus, queue: new DirectTaskQueue(new TaskWorker(repo, eventBus)),
      fetchProviderModels: async (url, init) => {
        expect(init.redirect).toBe("error");
        if (url.endsWith("/device/code")) {
          expect(JSON.parse(String(init.body))).toEqual({ client_id: "cloud-worker", supports_org_scope: true });
          return Response.json(grant);
        }
        if (url.endsWith("/device/token")) {
          expect(JSON.parse(String(init.body)).device_code).toBe(grant.device_code);
          return Response.json(tokens);
        }
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-access");
        expect(new Headers(init.headers).get("x-org-id")).toBe("workspace");
        return Response.json({ opencode: workspace, "opencode-go": workspace });
      },
    });
    const call = (path: string, body?: object, user = "owner") => fetch(new URL("/api/" + path, server.url), {
      method: body ? "POST" : "GET", headers: headers(user), body: JSON.stringify(body),
    });
    try {
      await call("auth/me");
      const start = await call("auth/provider/start-login", { provider: "opencode" });
      const { id } = flowResponse.parse(await start.json()).flow;
      const path = "auth/provider/flow/" + id;
      expect((await call(path, undefined, "other")).status).toBe(404);
      expect(await (await call("auth/provider/cancel-flow", { flowId: id }, "other")).json()).toEqual({ ok: false });
      const waiting = await (await call(path)).text();
      expect(waiting).toContain(grant.user_code);
      expect(waiting).not.toContain(grant.device_code);
      await Bun.sleep(1150);
      const approved = await (await call(path)).text();
      expect(approved).toContain("succeeded");
      expect(approved).not.toContain("private-");
      expect(await (await call("auth/session/opencode")).json()).toMatchObject({ configured: true, authMode: "subscription" });
      expect(await (await call("models?harness=opencode&authMode=api_key")).json()).toMatchObject({
        models: [{ id: "opencode-go/glm-5.3", requiresApiKey: false }],
      });
      expect(await repo.getUser("owner")).toMatchObject({ defaultModel: "opencode", defaultAuthMode: "subscription" });
      expect(await repo.getAuthSession("opencode", "other")).toBeNull();
      const second = await call("auth/provider/start-login", { provider: "opencode" });
      const flowId = flowResponse.parse(await second.json()).flow.id;
      expect(await (await call("auth/provider/cancel-flow", { flowId })).json()).toEqual({ ok: true });
      expect(await (await call("auth/provider/flow/" + flowId)).json()).toMatchObject({ flow: { phase: "cancelled" } });
      const next = await call("auth/provider/start-login", { provider: "opencode" });
      const pending = flowResponse.parse(await next.json()).flow.id;
      await call("auth/logout", {});
      expect(await (await call("auth/provider/flow/" + pending)).json()).toMatchObject({ flow: { phase: "cancelled" } });
    } finally {
      server.stop(true);
    }
  });

  test("rotates a single-use refresh token once and keeps the selected organization", async () => {
    const repo = new MemoryTaskRepository();
    await repo.saveAuthSession("opencode", JSON.stringify({
      access: "old", refresh: "refresh-once", expiresAt: 0, orgId: "workspace",
    }), "user", "subscription");
    let requests = 0;
    const access = () => openCodeAccess(repo, "user", async (url, init) => {
      requests++;
      expect(url).toBe("https://opencode.ai/console/auth/device/token");
      expect(JSON.parse(String(init.body))).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-once" });
      return Response.json({ ...tokens, org_id: null });
    });
    const [first, second] = await Promise.all([access(), access()]);
    expect(first).toEqual({ access: tokens.access_token, orgId: "workspace" });
    expect(second).toEqual(first);
    expect(parseOpenCodeSession(await repo.getAuthSession("opencode", "user") ?? "")?.refresh).toBe(tokens.refresh_token);
    expect(requests).toBe(1);
    const proxy = new ClaudeInferenceProxy(new URL("https://example.com"), async (url, init) => {
      expect(url.pathname).toBe("/inference/go/anthropic/v1/messages");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + tokens.access_token);
      expect(new Headers(init.headers).get("x-org-id")).toBe("workspace");
      return Response.json({});
    });
    for (const go of [true, false]) {
      await proxy.withTurn(access, 10_000, new AbortController().signal, async (connection) => {
        expect(JSON.stringify(connection)).not.toContain("private-");
        const url = new URL(connection.baseUrl + "/v1/messages");
        const res = await proxy.forward(new Request(url.href, {
          method: "POST", headers: { Authorization: "Bearer " + connection.token }, body: JSON.stringify({ model: "glm-5.3" }),
        }), url);
        expect(res.status).toBe(go ? 200 : 401);
      }, { sessionId: "id", go, model: "glm-5.3" });
    }
    expect(requests).toBe(1);
  });
});
