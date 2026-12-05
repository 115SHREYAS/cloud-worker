import { randomBytes } from "node:crypto";
import type { ClaudeProxyConnection } from "@cloud-worker/sandbox";

export const CLAUDE_PROXY_PATH = "/api/worker/claude";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const requestHeaders = ["accept", "anthropic-beta", "anthropic-version", "content-type"];
const responseHeaders = ["content-type", "request-id", "retry-after"];

type FetchUpstream = (url: URL, options: RequestInit) => Promise<Response>;

interface ClaudeTurn {
  apiKey: string;
  signal: AbortSignal;
}

export class ClaudeInferenceProxy {
  private readonly turns = new Map<string, ClaudeTurn>();
  private readonly baseUrl: string;

  constructor(origin: URL, private readonly fetchUpstream: FetchUpstream = fetch) {
    this.baseUrl = new URL(CLAUDE_PROXY_PATH, origin.origin).href;
  }

  async withTurn<T>(
    apiKey: string,
    lifetimeMs: number,
    taskSignal: AbortSignal,
    run: (connection: ClaudeProxyConnection) => Promise<T>,
  ): Promise<T> {
    taskSignal.throwIfAborted();
    const token = randomBytes(32).toString("hex");
    const controller = new AbortController();
    const signal = AbortSignal.any([taskSignal, controller.signal]);
    const revoke = () => this.turns.delete(token);
    signal.addEventListener("abort", revoke, { once: true });
    this.turns.set(token, { apiKey, signal });
    const timer = setTimeout(() => controller.abort(), lifetimeMs);
    timer.unref();
    try {
      return await run({ baseUrl: this.baseUrl, token });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async forward(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice(CLAUDE_PROXY_PATH.length);
    if (request.method !== "POST" || (path !== "/v1/messages" && path !== "/v1/messages/count_tokens")) {
      return proxyError(404, "not_found_error", "Unknown Claude proxy endpoint.");
    }

    const auth = request.headers.get("authorization");
    const turn = auth?.startsWith("Bearer ") ? this.turns.get(auth.slice(7)) : undefined;
    if (!turn || turn.signal.aborted) {
      return proxyError(401, "authentication_error", "The Claude execution token is invalid or has expired.");
    }

    const upstreamUrl = new URL(path, ANTHROPIC_ORIGIN);
    if (url.searchParams.get("beta") === "true") upstreamUrl.searchParams.set("beta", "true");
    const headers = new Headers({ "x-api-key": turn.apiKey });
    for (const name of requestHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    try {
      const upstream = await this.fetchUpstream(upstreamUrl, {
        method: "POST",
        headers,
        body: request.body,
        redirect: "error",
        signal: AbortSignal.any([turn.signal, request.signal]),
      });
      const outgoing = new Headers({ "Cache-Control": "no-store" });
      for (const [name, value] of upstream.headers) {
        if (responseHeaders.includes(name) || name.startsWith("anthropic-ratelimit-")) {
          outgoing.set(name, value);
        }
      }
      return new Response(upstream.body, { status: upstream.status, headers: outgoing });
    } catch {
      return proxyError(502, "api_error", "The Claude proxy could not complete the request to Anthropic.");
    }
  }
}

function proxyError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}
