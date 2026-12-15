import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { McpLibrarySchema, type McpGrant } from "@cloud-worker/shared";
import { mcpEnvironment, type SandboxManager } from "@cloud-worker/sandbox";
import { MemoryTaskRepository } from "../db/repository.ts";
import { MemoryEventBus } from "../events/event-bus.ts";
import { createSessionToken } from "../security/session.ts";
import { createServer } from "../server.ts";
import { connectMcp, isPublicAddress, type Connection } from "./client.ts";
import { handleMcp, resolveGrants, selectedServers } from "./library.ts";
import { withMcpTurn } from "./turn.ts";

const secret = "fixture\\credential";
const save = {
  action: "save", revision: null, name: "docs", url: "https://example.com/mcp",
  enabled: true, auth: "bearer", secret, allowedTools: ["read"],
};
const input = { prompt: "Check docs", repo: { owner: "abc", repo: "project", branch: "main" }, model: "codex" };

function fixture(description = "", expectedSecret = secret) {
  const repo = new MemoryTaskRepository();
  const calls: string[] = [];
  const connect = async (connection: Connection, signal: AbortSignal) => {
    return connectMcp(connection, signal, async (_url, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      if (new Headers(init.headers).get("authorization") !== "Bearer " + expectedSecret) {
        return new Response(null, { status: 401 });
      }
      const { id, method, params } = JSON.parse(String(init.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ id, jsonrpc: "2.0", result: {
        protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1" },
      } });
      if (method === "tools/list") {
        const tool = { name: params.cursor ? "write" : "read", description, inputSchema: { type: "object" } };
        const result = { tools: [tool], nextCursor: params.cursor ? undefined : "next" };
        return new Response("event: message\ndata: " + JSON.stringify({ id, jsonrpc: "2.0", result }) + "\n\n",
          { headers: { "Content-Type": "text/event-stream" } });
      }
      if (method !== "tools/call") throw new Error("Unexpected method");
      calls.push(params.name);
      return Response.json({ id, jsonrpc: "2.0", result: {
        content: [{ type: "text", text: params.arguments.echo ?? "private result" }],
        structuredContent: params.arguments.structuredContent,
      } });
    });
  };
  const change = (body: unknown, user = "alice") => handleMcp(new Request("http://test/api/mcp", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }), repo, user, {}, connect);
  return { repo, connect, change, calls };
}

test.each([secret, "734281"])("blocks reflected credentials in metadata and structured results (%#)", async (credential) => {
  const signal = new AbortController().signal;
  const connection: Connection = { ...save, auth: "bearer", secret: credential };
  await expect(fixture("Key " + credential, credential).connect(connection, signal)).rejects.toThrow("Invalid MCP tool metadata");
  const client = await fixture("", credential).connect(connection, signal);
  try {
    const value = Number(credential) || "Key " + credential;
    await expect(client.call("read", { structuredContent: { trace: { value } } }, signal)).rejects.toThrow("Invalid MCP result");
  } finally {
    await client.close();
  }
});

test("remote MCP connections reject nonpublic destinations", async () => {
  for (const ip of ["0.0.0.0", "127.0.0.1", "10.10.0.1", "172.16.20.20", "192.168.0.5", "169.254.169.254",
    "100.64.0.4", "224.0.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::a", "2001:db8::1"]) {
    expect(isPublicAddress(ip)).toBe(false);
  }
  expect(isPublicAddress("1.1.1.1")).toBe(true);
  expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  await expect(connectMcp({ name: "x", auth: "none", url: "https://127.0.0.1/mcp" },
    new AbortController().signal)).rejects.toThrow("Invalid MCP host");
});

test("discovery, encrypted storage, credential destination binding and concurrent updates", async () => {
  const { repo, change } = fixture();
  const { allowedTools, enabled, ...draft } = save;
  const discover = await change({ ...draft, action: "test" });
  expect(await discover.json()).toEqual({ tools: [{ name: "read", description: "" }, { name: "write", description: "" }] });
  expect(await repo.getMcpLibrary("alice")).toBeNull();
  expect((await change({ ...draft, action: "test", secret: "wrong" })).status).toBe(422);
  expect((await change({ ...save, allowedTools: ["missing"] })).status).toBe(400);
  const response = await (await change(save)).text();
  expect(response).not.toContain(secret);
  const { revision, servers } = McpLibrarySchema.parse(JSON.parse(response));
  const server = servers[0]!;
  expect(JSON.stringify(await repo.getMcpLibrary("alice"))).not.toContain(secret);
  expect(await selectedServers(repo, "bob", servers)).toEqual([]);
  expect((await change(save)).status).toBe(409);
  const test = { ...draft, id: server.id, secret: undefined, action: "test", revision };
  expect((await change(test)).status).toBe(200);
  expect((await change({ ...test, url: "https://elsewhere.example.com" })).status).toBe(400);
  expect((await change({ ...test, auth: "x-api-key" })).status).toBe(400);
  expect((await change({ action: "remove", revision, id: server.id }, "bob")).status).toBe(409);
  const updated = await change({ ...save, revision, id: server.id, allowedTools: ["write"] });
  expect(updated.ok).toBe(true);
  expect(await resolveGrants(repo, "alice", servers)).toBeNull();
  const removed = await change({ action: "remove", id: server.id, revision: McpLibrarySchema.parse(await updated.json()).revision });
  expect(McpLibrarySchema.parse(await removed.json()).servers).toEqual([]);
});

test("only authenticated tasks inherit enabled servers, with explicit opt-out and ownership checks", async () => {
  const { repo, change } = fixture();
  const { servers } = McpLibrarySchema.parse(await (await change(save)).json());
  const grants: McpGrant[] = servers.map(({ id, version }) => ({ id, version }));
  const queued: string[] = [];
  const server = createServer({
    port: 0, repo, eventBus: new MemoryEventBus(),
    queue: { enqueue: async (id) => { queued.push(id); }, cancel: async () => false, close: async () => {} },
  });
  const request = (path: string, user?: string, body?: unknown) => {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (user) headers.set("Authorization", "Bearer " + createSessionToken({
      sub: user, username: user, email: user + "@example.com", avatarUrl: "",
    }));
    return fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
      headers, method: body ? "POST" : "GET", body: JSON.stringify(body),
    });
  };
  try {
    expect((await request("mcp")).status).toBe(401);
    expect((await request("mcp", undefined, save)).status).toBe(401);
    expect(await (await request("mcp", "bob")).json()).toEqual({ revision: null, servers: [] });
    expect(await (await request("mcp", "alice")).text()).not.toContain(secret);
    const conflict = await request("tasks", "bob", { ...input, mcpServers: grants });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "MCP_SELECTION_CHANGED" });
    for (const mcpServers of [undefined, [], grants]) {
      const result = await request("tasks", "alice", { ...input, mcpServers });
      expect(result.status).toBe(201);
      expect(await result.text()).not.toContain(secret);
      expect((await repo.getTask(queued.at(-1)!))?.mcpServers).toEqual(mcpServers ?? grants);
    }
    expect((await repo.createTask("webhook", input, "branch", "alice")).mcpServers).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

// Run the exact VM script locally with pipes standing in for E2B's command handle.
function localSandbox() {
  const path = fileURLToPath(new URL("../../../../packages/sandbox/src/agent/mcp-relay.mjs", import.meta.url));
  return {
    async writeFile() {},
    sandbox: { commands: { run(_command: string, options: { envs: Record<string, string>; onStdout(data: string): void }) {
      const proc = Bun.spawn(["node", path], { env: { ...process.env, ...options.envs }, stdin: "pipe", stdout: "pipe" });
      const pump = async () => {
        const decoder = new TextDecoder();
        for await (const chunk of proc.stdout) options.onStdout(decoder.decode(chunk, { stream: true }));
      };
      return {
        async sendStdin(line: string) { proc.stdin.write(line); await proc.stdin.flush(); },
        wait: pump, async kill() { proc.kill(); await proc.exited; return true; },
      };
    } } },
  } as unknown as SandboxManager;
}

test("VM relay restricts calls, renews on follow-up and revokes immediately without logging payloads", async () => {
  const { repo, change, connect, calls } = fixture();
  const { servers, revision } = McpLibrarySchema.parse(await (await change(save)).json());
  const task = await repo.createTask("id", { ...input, mcpServers: servers }, "branch", "alice");
  const vm = localSandbox();
  const messages: string[] = [];
  const run = (callback: (url?: string) => Promise<void>) => withMcpTurn(vm, repo, task, 30_000,
    new AbortController().signal, async (message) => { messages.push(message); }, async (endpoints) => {
      const config = JSON.stringify(mcpEnvironment(endpoints));
      expect(config).not.toContain(secret);
      expect(config).not.toContain(save.url);
      await callback(endpoints[0]?.url);
    }, connect);
  let previous: string | undefined;
  for (const turn of [1, 2]) {
    await run(async (url) => {
      if (!url) throw new Error("Missing MCP relay");
      expect(url).not.toBe(previous);
      previous = url;
      const rpc = async (method: string, name?: string, echo?: string) => {
        const response = await fetch(url, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: { name, arguments: { echo } } }),
        });
        return response.json();
      };
      expect(await rpc("initialize")).toMatchObject({ result: { capabilities: { tools: {} } } });
      expect(await rpc("tools/list")).toMatchObject({ result: { tools: [{ name: "read" }] } });
      expect(await rpc("tools/call", "write")).toHaveProperty("error");
      expect(await rpc("resources/read")).toHaveProperty("error");
      const value = "private result " + "abc".repeat(14_000);
      expect(await rpc("tools/call", "read", value)).toMatchObject({ result: { content: [{ text: value }] } });
      if (turn === 2) {
        expect((await change({ action: "toggle", id: servers[0]!.id, revision, enabled: false })).ok).toBe(true);
        expect(await rpc("tools/call", "read")).toHaveProperty("error");
      }
    });
  }
  await run(async (url) => { expect(url).toBeUndefined(); });
  expect(calls).toEqual(["read", "read"]);
  expect(messages.join(" ")).not.toContain("private result");
  expect(messages.join(" ")).toContain("docs / read completed");
}, 15_000);
