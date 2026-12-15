import { z } from "zod";
import {
  MAX_MCP_SERVERS, McpChangeSchema, McpLibrarySchema, McpServerSchema, type McpGrant,
} from "@cloud-worker/shared";
import type { TaskRepository } from "../db/repository.ts";
import { decryptCredential, encryptCredential } from "../security/crypto.ts";
import { connectMcp } from "./client.ts";

const storedServers = z.array(McpServerSchema.extend({ secret: z.string().optional() })).max(MAX_MCP_SERVERS);
export type StoredServer = z.infer<typeof storedServers>[number];

async function loadLibrary(repo: TaskRepository, userId: string) {
  const row = await repo.getMcpLibrary(userId);
  if (!row) return { revision: null, servers: [] };
  try {
    return { revision: row.revision, servers: storedServers.parse(JSON.parse(decryptCredential(row.payload))) };
  } catch {
    throw new Error("Could not read your MCP settings. Check the server encryption key.");
  }
}

export async function selectedServers(repo: TaskRepository, userId: string, grants?: McpGrant[]) {
  if (grants?.length === 0) return [];
  const { servers } = await loadLibrary(repo, userId);
  return servers.filter((server) => server.enabled &&
    (!grants || grants.some(({ id, version }) => id === server.id && version === server.version)));
}

export async function resolveGrants(repo: TaskRepository, userId: string, requested?: McpGrant[]) {
  const selected = await selectedServers(repo, userId, requested);
  if (requested && selected.length !== requested.length) return null;
  return selected.map(({ id, version }) => ({ id, version }));
}

export async function handleMcp(
  req: Request, repo: TaskRepository, userId: string, cors: Record<string, string>, connect = connectMcp,
) {
  const headers = { ...cors, "Cache-Control": "no-store" };
  const error = (message: string, status = 400) => Response.json({ error: message }, { status, headers });
  const conflict = () => error("MCP settings changed. Reload the server list and try again.", 409);
  const current = await loadLibrary(repo, userId);
  if (req.method === "GET") return Response.json(McpLibrarySchema.parse(current), { headers });
  if (!req.body || !req.headers.get("content-type")?.startsWith("application/json")) return error("Expected JSON.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) return error("MCP settings are too large.", 413);
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return error("Invalid JSON.");
  }
  const parsed = McpChangeSchema.safeParse(body);
  if (!parsed.success) return error("Check the server name, HTTPS URL, credential and selected tools.");
  const change = parsed.data;
  if (current.revision !== change.revision) return conflict();
  const servers = new Map(current.servers.map((server) => [server.id, server]));
  const existing = change.id ? servers.get(change.id) : undefined;
  if (change.id && !existing) return error("Server not found.", 404);
  if (change.action === "remove") servers.delete(change.id);
  else if (change.action === "toggle") {
    if (!existing) return error("Server not found.", 404);
    servers.set(change.id, { ...existing, enabled: change.enabled, version: crypto.randomUUID() });
  } else {
    if (!existing && servers.size >= MAX_MCP_SERVERS) return error("You have reached the MCP server limit.");
    const { name, url, auth } = change;
    if (current.servers.some((server) => server.id !== change.id && server.name === name)) {
      return error("Choose a unique server name.");
    }
    // A blank credential can only reuse a saved secret for exactly the same destination.
    const secret = auth === "none" ? undefined : change.secret ??
      (existing?.url === url && existing.auth === auth ? existing.secret : undefined);
    if (auth !== "none" && !secret) return error("Enter a credential for this endpoint.");
    const connection = { name, url, auth, secret };
    const client = await connect(connection, req.signal).catch(() => null);
    if (!client) return error("Could not discover tools. Check the public HTTPS endpoint and credentials.", 422);
    const { discovery } = client;
    await client.close();
    if (change.action === "test") return Response.json(discovery, { headers });
    const available = new Set(discovery.tools.map((tool) => tool.name));
    if (!change.allowedTools.every((tool) => available.has(tool))) {
      return error("The tool list changed. Test the connection again.");
    }
    const id = change.id ?? crypto.randomUUID();
    servers.set(id, { id, version: crypto.randomUUID(), ...connection, enabled: change.enabled, allowedTools: change.allowedTools });
  }
  const revision = crypto.randomUUID();
  const next = storedServers.parse([...servers.values()]);
  const payload = encryptCredential(JSON.stringify(next));
  if (!await repo.saveMcpLibrary(userId, current.revision, { revision, payload })) return conflict();
  return Response.json(McpLibrarySchema.parse({ revision, servers: next }), { headers });
}
