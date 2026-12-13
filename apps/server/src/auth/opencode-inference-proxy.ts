import { OPENCODE_GO_MODEL } from "@cloud-worker/shared";
import type { OpenCodeProxyConnection } from "@cloud-worker/sandbox";
import { z } from "zod";
import type { OpenCodeAccess } from "./opencode-session.ts";
import { InferenceTurns } from "./inference-turns.ts";

export const OPENCODE_PROXY_PATH = "/api/worker/opencode";
const GO_ORIGIN = "https://opencode.ai/inference/go";
const GO_CHAT_URL = `${GO_ORIGIN}/openai/v1/chat/completions`;
const GO_USAGE_URL = `${GO_ORIGIN}/v1/usage`;
const USER_AGENT = "Cloud-Worker/1.0";
const GoRequestSchema = z.object({ model: z.string() }).passthrough();
type GoCredential = string | (() => Promise<OpenCodeAccess>);

type FetchUpstream = (url: string, options: RequestInit) => Promise<Response>;

export class OpenCodeInferenceProxy {
  private readonly turns = new InferenceTurns<{ credential: GoCredential; taskId: string; model: string }>();
  readonly baseUrl: string;

  constructor(origin: URL, private readonly fetchUpstream: FetchUpstream = fetch) {
    this.baseUrl = new URL(`${OPENCODE_PROXY_PATH}/v1`, origin.origin).href;
  }

  async validateKey(apiKey: string): Promise<"valid" | "unauthorized" | "no_plan" | "unavailable"> {
    try {
      const response = await this.fetchUpstream(GO_USAGE_URL, {
        headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": USER_AGENT },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (response.status === 401) return "unauthorized";
      if (response.status === 403) return "no_plan";
      return response.ok ? "valid" : "unavailable";
    } catch {
      return "unavailable";
    }
  }

  async withTurn<T>(
    credential: GoCredential,
    taskId: string,
    lifetimeMs: number,
    signal: AbortSignal,
    run: (connection: OpenCodeProxyConnection) => Promise<T>,
    model: string = OPENCODE_GO_MODEL,
  ): Promise<T> {
    return this.turns.run({ credential, taskId, model }, lifetimeMs, signal, (token) => run({ baseUrl: this.baseUrl, token }));
  }

  async forward(request: Request, url: URL): Promise<Response> {
    if (request.method !== "POST" || url.pathname !== `${OPENCODE_PROXY_PATH}/v1/chat/completions`) {
      return proxyError(404, "Unknown OpenCode proxy endpoint.");
    }
    const turn = this.turns.get(request);
    if (!turn) return proxyError(401, "The OpenCode execution token is invalid or expired.");
    const body = GoRequestSchema.safeParse(await request.json().catch(() => null));
    if (!body.success || body.data.model !== turn.value.model) return proxyError(400, "This task supports only the configured OpenCode Go model.");

    const { credential, taskId } = turn.value;
    const session = typeof credential === "string" ? { access: credential, orgId: undefined } : await credential().catch(() => null);
    if (!session) return proxyError(401, "Reconnect your OpenCode Go subscription.");
    try {
      const response = await this.fetchUpstream(GO_CHAT_URL, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + session.access,
          ...(session.orgId && { "x-org-id": session.orgId }),
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          "x-opencode-session": taskId,
        },
        body: JSON.stringify(body.data),
        redirect: "error",
        signal: AbortSignal.any([turn.signal, request.signal]),
      });
      const headers = new Headers({ "Cache-Control": "no-store" });
      for (const name of ["content-type", "retry-after", "request-id"]) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return proxyError(502, "Could not reach OpenCode Go.");
    }
  }
}

function proxyError(status: number, message: string) {
  return Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } });
}
