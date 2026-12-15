import { describe, expect, test } from "bun:test";
import { MemoryTaskRepository } from "../db/repository.ts";
import { MemoryEventBus } from "../events/event-bus.ts";
import { DirectTaskQueue } from "../queue/task-queue.ts";
import { TaskWorker } from "../queue/task-worker.ts";
import { createServer } from "../server.ts";
import { CLAUDE_PROXY_PATH, ClaudeInferenceProxy } from "./claude-inference-proxy.ts";

const origin = new URL("https://cloud-worker.example");
const firstKey = "sk-ant-api03-first-test-key";
const secondKey = "sk-ant-api03-second-test-key";

describe("Claude inference proxy", () => {
  test("routes OpenCode turns to the chosen plan with a stable session and no Anthropic key", async () => {
    const key = "oc_sk_test_opencode";
    const calls: string[] = [];
    const proxy = new ClaudeInferenceProxy(origin, async (url, init) => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${key}`);
      expect(headers.get("x-api-key")).toBeNull();
      expect(headers.get("x-opencode-session")).toBe("task-id");
      calls.push(url.href);
      return Response.json({ ok: true });
    });
    for (const go of [true, false]) {
      await proxy.withTurn(key, 30_000, new AbortController().signal, async (connection) => {
        expect(connection.aliasModel).toBe("glm-5.3");
        expect(JSON.stringify(connection)).not.toContain(key);
        const url = new URL(connection.baseUrl + "/v1/messages");
        const otherModel = await proxy.forward(new Request(url.href, {
          method: "POST", body: JSON.stringify({ model: "other" }),
          headers: { Authorization: 'Bearer ' + connection.token },
        }), url);
        expect(otherModel.status).toBe(400);
        const response = await proxy.forward(new Request(url.href, {
          method: "POST", body: JSON.stringify({ model: "glm-5.3" }),
          headers: { Authorization: `Bearer ${connection.token}`, "x-api-key": "untrusted", "x-opencode-session": "other" },
        }), url);
        expect(response.status).toBe(200);
      }, { go, sessionId: "task-id", model: "glm-5.3" });
    }
    expect(calls).toEqual([
      "https://opencode.ai/inference/go/anthropic/v1/messages",
      "https://opencode.ai/inference/anthropic/v1/messages",
    ]);
  });

  test("streams authorized requests through the server with the owning turn's key", async () => {
    const calls: Array<{ url: string; headers: Headers; redirect?: RequestInit["redirect"] }> = [];
    let streamController: ReadableStreamDefaultController<string> | undefined;
    const proxy = new ClaudeInferenceProxy(origin, async (url, options) => {
      calls.push({ url: url.href, headers: new Headers(options.headers), redirect: options.redirect });
      const body = await new Response(options.body).json();
      expect(body).toEqual({ model: "claude-sonnet-5-5" });
      if (url.pathname.endsWith("count_tokens")) {
        return Response.json({ input_tokens: 123 });
      }
      return new Response(new ReadableStream<string>({
        start(controller) {
          streamController = controller;
          controller.enqueue("event: message_start\ndata: {}\n\n");
        },
      }).pipeThrough(new TextEncoderStream()), {
        headers: {
          "Content-Type": "text/event-stream",
          "Request-Id": "req-test",
          "X-API-Key": "do-not-relay",
        },
      });
    });
    const repo = new MemoryTaskRepository();
    const eventBus = new MemoryEventBus();
    const server = createServer({
      port: 0, repo, eventBus,
      queue: new DirectTaskQueue(new TaskWorker(repo, eventBus)),
      claudeProxy: proxy,
    });
    const request = (token: string, path: string) => fetch(`${server.url.origin}${CLAUDE_PROXY_PATH}${path}`, {
      method: "POST",
      body: JSON.stringify({ model: "claude-sonnet-5-5" }),
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Api-Key": "untrusted-vm-key",
        "Content-Type": "application/json",
        "Anthropic-Version": "2023-06-01",
        "Anthropic-Beta": "example-beta",
      },
    });
    try {
      const signal = new AbortController().signal;
      const firstToken = await proxy.withTurn(firstKey, 30_000, signal, async ({ baseUrl, token }) => {
        expect(baseUrl).toBe(`${origin.origin}${CLAUDE_PROXY_PATH}`);
        expect(token).not.toBe(firstKey);
        expect((await request("unknown", "/v1/messages")).status).toBe(401);
        expect((await request(token, "/v1/models")).status).toBe(404);

        const response = await request(token, "/v1/messages?beta=true&host=example.com");
        expect(response.status).toBe(200);
        expect(response.headers.get("x-api-key")).toBeNull();
        expect(response.headers.get("request-id")).toBe("req-test");
        if (!response.body || !streamController) throw new Error("No response stream");
        const reader = response.body.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("message_start");
        streamController.enqueue("event: message_stop\ndata: {}\n\n");
        streamController.close();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("message_stop");
        expect((await reader.read()).done).toBe(true);

        await proxy.withTurn(secondKey, 30_000, signal, async ({ token: otherToken }) => {
          expect(otherToken).not.toBe(token);
          const counted = await request(otherToken, "/v1/messages/count_tokens");
          expect(await counted.json()).toEqual({ input_tokens: 123 });
        });
        return token;
      });
      expect((await request(firstToken, "/v1/messages")).status).toBe(401);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
      expect(calls[0]?.headers.get("x-api-key")).toBe(firstKey);
      expect(calls[0]?.headers.get("authorization")).toBeNull();
      expect(calls[0]?.headers.get("anthropic-beta")).toBe("example-beta");
      expect(calls[0]?.redirect).toBe("error");
      expect(calls[1]?.headers.get("x-api-key")).toBe(secondKey);
    } finally {
      server.stop(true);
    }
  });

  test("revokes cancelled and expired turns and aborts in-flight requests", async () => {
    const proxy = new ClaudeInferenceProxy(origin, (_url, { signal }) => new Promise((_, reject) => {
      if (!signal) throw new Error("Upstream request has no abort signal");
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const url = new URL(`${CLAUDE_PROXY_PATH}/v1/messages`, origin);
    const forward = (token: string) => proxy.forward(new Request(url.href, {
      method: "POST", headers: { Authorization: `Bearer ${token}` },
    }), url);
    const controller = new AbortController();
    await proxy.withTurn(firstKey, 30_000, controller.signal, async ({ token }) => {
      const pending = forward(token);
      controller.abort();
      expect((await pending).status).toBe(502);
      expect((await forward(token)).status).toBe(401);
    });
    await proxy.withTurn(firstKey, 1, new AbortController().signal, async ({ token }) => {
      expect((await forward(token)).status).toBe(502);
      expect((await forward(token)).status).toBe(401);
    });
  });
});
