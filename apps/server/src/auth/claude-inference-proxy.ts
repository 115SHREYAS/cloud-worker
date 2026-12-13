import { z } from "zod";
import { InferenceTurns } from "./inference-turns.ts";
import type { ClaudeProxyConnection } from "@cloud-worker/sandbox";
import type { OpenCodeAccess } from "./opencode-session.ts";

export const CLAUDE_PROXY_PATH = "/api/worker/claude";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const requestHeaders = ["accept", "anthropic-beta", "anthropic-version", "content-type"];
const responseHeaders = ["content-type", "request-id", "retry-after"];

type FetchUpstream = (url: URL, options: RequestInit) => Promise<Response>;

interface ClaudeTurn {
  credential: string | (() => Promise<OpenCodeAccess>);
  openCode?: { go: boolean; sessionId: string; model: string };
}

export class ClaudeInferenceProxy {
  private readonly turns = new InferenceTurns<ClaudeTurn>();
  private readonly baseUrl: string;

  constructor(origin: URL, private readonly fetchUpstream: FetchUpstream = fetch) {
    this.baseUrl = new URL(CLAUDE_PROXY_PATH, origin.origin).href;
  }

  async withTurn<T>(
    credential: ClaudeTurn["credential"],
    lifetimeMs: number,
    taskSignal: AbortSignal,
    run: (connection: ClaudeProxyConnection) => Promise<T>,
    openCode?: ClaudeTurn["openCode"],
  ): Promise<T> {
    return this.turns.run({ credential, openCode }, lifetimeMs, taskSignal, (token) =>
      run({ baseUrl: this.baseUrl, token, aliasModel: openCode?.model }),
    );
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

    const { openCode, credential } = turn.value;
    const upstreamUrl = openCode
      ? new URL(`https://opencode.ai/inference${openCode.go ? "/go" : ""}/anthropic${path}`)
      : new URL(path, ANTHROPIC_ORIGIN);
    if (url.searchParams.get("beta") === "true") upstreamUrl.searchParams.set("beta", "true");
    const headers = new Headers();
    if (typeof credential === "function") {
      if (!openCode?.go) return proxyError(401, "authentication_error", "Select a Go model.");
      const session = await credential().catch(() => null);
      if (!session) {
        return proxyError(401, "authentication_error", "Reconnect your OpenCode Go subscription.");
      }
      headers.set("authorization", `Bearer ${session.access}`);
      if (session.orgId) headers.set("x-org-id", session.orgId);
    } else if (openCode) {
      headers.set("authorization", `Bearer ${credential}`);
    } else {
      headers.set("x-api-key", credential);
    }
    let body: RequestInit["body"] = request.body;
    if (openCode) {
      const payload = await request.json().catch(() => null);
      const parsed = z.object({ model: z.literal(openCode.model) }).safeParse(payload);
      if (!parsed.success) return proxyError(400, "invalid_request_error", "Use the selected OpenCode model.");
      body = JSON.stringify(payload);
      headers.set("x-opencode-session", openCode.sessionId);
    }
    for (const name of requestHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }

    try {
      turn.signal.throwIfAborted();
      const upstream = await this.fetchUpstream(upstreamUrl, {
        method: "POST",
        headers,
        body,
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
      return proxyError(502, "api_error", "The inference proxy could not reach the selected provider.");
    }
  }
}

function proxyError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}
