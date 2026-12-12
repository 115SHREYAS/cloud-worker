import { InferenceTurns } from "./inference-turns.ts";
import type { ClaudeProxyConnection } from "@cloud-worker/sandbox";

export const CLAUDE_PROXY_PATH = "/api/worker/claude";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const requestHeaders = ["accept", "anthropic-beta", "anthropic-version", "content-type"];
const responseHeaders = ["content-type", "request-id", "retry-after"];

type FetchUpstream = (url: URL, options: RequestInit) => Promise<Response>;

export class ClaudeInferenceProxy {
  private readonly turns = new InferenceTurns<string>();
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
    return this.turns.run(apiKey, lifetimeMs, taskSignal, (token) => run({ baseUrl: this.baseUrl, token }));
  }

  async forward(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice(CLAUDE_PROXY_PATH.length);
    if (request.method !== "POST" || (path !== "/v1/messages" && path !== "/v1/messages/count_tokens")) {
      return proxyError(404, "not_found_error", "Unknown Claude proxy endpoint.");
    }

    const turn = this.turns.get(request);
    if (!turn) {
      return proxyError(401, "authentication_error", "The Claude execution token is invalid or has expired.");
    }

    const upstreamUrl = new URL(path, ANTHROPIC_ORIGIN);
    if (url.searchParams.get("beta") === "true") upstreamUrl.searchParams.set("beta", "true");
    const headers = new Headers({ "x-api-key": turn.value });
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
