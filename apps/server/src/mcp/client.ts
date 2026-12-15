import { lookup } from "node:dns/promises";
import { request } from "node:https";
import ipaddr from "ipaddr.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpDiscoverySchema, McpUrlSchema, type McpConnection } from "@cloud-worker/shared";

export type Connection = McpConnection & { secret?: string };

// Inspect decoded data so JSON escaping cannot hide a reflected credential.
function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === "string") return value.includes(secret);
  if (value === null || typeof value !== "object") return String(value) === secret;
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, secret));
  return Object.entries(value).some(([key, item]) => key.includes(secret) || containsSecret(item, secret));
}

export function isPublicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || (ip.toByteArray()[0]! >> 5) === 1);
}

// Resolve once per session and connect to the validated IP. Keep the original
// name for TLS verification and Host, and never forward credentials on redirects.
async function remoteFetch(endpoint: URL, signal: AbortSignal): Promise<FetchLike> {
  const addresses = await lookup(endpoint.hostname, { all: true });
  const target = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  if (!target || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error("Invalid MCP host");
  return async (url, init) => {
    if (new URL(url).href !== endpoint.href) throw new Error("Unexpected MCP URL");
    // We only request tools. No persistent server-initiated event stream.
    if (init?.method === "GET") return new Response(null, { status: 405 });
    if (init?.method !== "POST" && init?.method !== "DELETE") throw new Error("Invalid MCP method");
    const headers = new Headers(init.headers);
    headers.set("Host", endpoint.host);
    const signals = [signal, AbortSignal.timeout(init.method === "DELETE" ? 2000 : 45_000)];
    if (init.signal) signals.push(init.signal);
    const lifetime = AbortSignal.any(signals);
    lifetime.throwIfAborted();
    return new Promise<Response>((resolve, reject) => {
      const req = request({
        hostname: target.address, servername: endpoint.hostname, path: endpoint.pathname,
        method: init.method, agent: false, headers: Object.fromEntries(headers), signal: lifetime,
      }, (res) => {
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300 || [202, 204, 205].includes(status)) {
          res.destroy();
          resolve(new Response(null, { status }));
          return;
        }
        const responseHeaders = new Headers();
        for (const name of ["content-type", "mcp-session-id"]) {
          const value = res.headers[name];
          if (typeof value === "string") responseHeaders.set(name, value);
        }
        let size = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > 2 * 1024 * 1024) return res.destroy(new Error("MCP response too large"));
              controller.enqueue(chunk);
            });
            res.once("end", () => controller.close());
            res.once("error", (error) => controller.error(error));
          },
          cancel() { res.destroy(); },
        });
        resolve(new Response(stream, { status, headers: responseHeaders }));
      });
      req.on("error", reject);
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
}

export async function connectMcp(connection: Connection, lifetime: AbortSignal, fetcher?: FetchLike) {
  const endpoint = new URL(McpUrlSchema.parse(connection.url));
  const headers = new Headers();
  if (connection.auth !== "none") {
    if (!connection.secret) throw new Error("Missing credential");
    if (connection.auth === "bearer") headers.set("Authorization", "Bearer " + connection.secret);
    else headers.set(connection.auth, connection.secret);
  }
  const client = new Client({ name: "cloud-worker", version: "1.0.0" });
  const timeout = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: fetcher ?? await remoteFetch(endpoint, lifetime),
    requestInit: { headers },
  });
  const close = async () => {
    if (transport.sessionId && !lifetime.aborted) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { signal: timeout });
    const tools: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      // Do not compile third-party output schemas on the control plane.
      const result = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, { signal: timeout });
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (tools.length > 256 || JSON.stringify(tools).length > 512_000) throw new Error("MCP catalog too large");
      if (!cursor) break;
    }
    if (cursor || new Set(tools.map((tool) => tool.name)).size !== tools.length) throw new Error("Invalid MCP catalog");
    if (connection.secret && containsSecret(tools, connection.secret)) throw new Error("Invalid MCP tool metadata");
    const discovery = McpDiscoverySchema.parse({ tools: tools.map(({ name, description }) => ({
      name, description: description?.slice(0, 512) ?? "",
    })) });
    return {
      tools, discovery, close,
      call: async (name: string, args: Record<string, unknown>, signal: AbortSignal) => {
        const result = await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema,
          { signal: AbortSignal.any([lifetime, signal]), timeout: 45_000 });
        if (connection.secret && containsSecret(result, connection.secret)) throw new Error("Invalid MCP result");
        const { content, structuredContent, isError } = result;
        return { content, structuredContent, isError };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type McpClient = Awaited<ReturnType<typeof connectMcp>>;
