import { describe, expect, it } from "bun:test";
import { OPENCODE_GO_MODEL } from "@cloud-worker/shared";
import { OpenCodeInferenceProxy } from "./opencode-inference-proxy.ts";

describe("OpenCode Go inference proxy", () => {
  it("uses only the owning turn's key and a stable session ID, then revokes that turn", async () => {
    const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const proxy = new OpenCodeInferenceProxy(new URL("https://worker.example"), async (url, options) => {
      calls.push({ url, headers: new Headers(options.headers), body: options.body });
      return new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    });
    const signal = new AbortController().signal;
    const send = (baseUrl: string, token: string, model: string) => {
      const url = new URL(`${baseUrl}/chat/completions`);
      return proxy.forward(new Request(url.href, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "x-opencode-session": "untrusted" },
        body: JSON.stringify({ model, messages: [] }),
      }), url);
    };

    for (const apiKey of ["oc_sk_owner", "oc_sk_rotated"]) {
      const { baseUrl, token } = await proxy.withTurn(apiKey, "task_1", 10_000, signal, async (connection) => {
        expect(connection.token).not.toBe(apiKey);
        expect((await send(connection.baseUrl, connection.token, "big-pickle")).status).toBe(400);
        const response = await send(connection.baseUrl, connection.token, OPENCODE_GO_MODEL);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("data: [DONE]\n\n");
        return connection;
      });
      expect((await send(baseUrl, token, OPENCODE_GO_MODEL)).status).toBe(401);
    }

    expect(calls).toHaveLength(2);
    expect(calls.map(({ headers }) => headers.get("authorization"))).toEqual(["Bearer oc_sk_owner", "Bearer oc_sk_rotated"]);
    expect(calls.every(({ url }) => url === "https://opencode.ai/inference/go/openai/v1/chat/completions")).toBe(true);
    expect(calls.every(({ headers }) => headers.get("x-opencode-session") === "task_1")).toBe(true);
    expect(calls.every(({ headers }) => headers.get("user-agent") === "Cloud-Worker/1.0")).toBe(true);
  });

  it("uses the selected Go model and workspace with subscription credentials", async () => {
    const proxy = new OpenCodeInferenceProxy(new URL("https://worker.example"), async (_, init) => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer refreshed");
      expect(headers.get("x-org-id")).toBe("workspace");
      return Response.json({});
    });
    const refresh = async () => ({ access: "refreshed", orgId: "workspace" });
    await proxy.withTurn(refresh, "task_2", 10_000, new AbortController().signal, async ({ baseUrl, token }) => {
      const url = new URL(baseUrl + "/chat/completions");
      const send = (model: string) => proxy.forward(new Request(url.href, {
        method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ model }),
      }), url);
      expect((await send(OPENCODE_GO_MODEL)).status).toBe(400);
      expect((await send("glm-5.3")).status).toBe(200);
    }, "glm-5.3");
  });

  it("uses the Go usage endpoint to distinguish invalid keys and missing subscriptions", async () => {
    let status = 200;
    const proxy = new OpenCodeInferenceProxy(new URL("https://worker.example"), async (url, options) => {
      expect(url).toBe("https://opencode.ai/inference/go/v1/usage");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer oc_sk_owner");
      return new Response(null, { status });
    });
    expect(await proxy.validateKey("oc_sk_owner")).toBe("valid");
    status = 401;
    expect(await proxy.validateKey("oc_sk_owner")).toBe("unauthorized");
    status = 403;
    expect(await proxy.validateKey("oc_sk_owner")).toBe("no_plan");
  });
});
