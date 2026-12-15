import { z } from "zod";
import { startMcpRelay, type McpEndpoint, type SandboxManager } from "@cloud-worker/sandbox";
import type { TaskRecord, TaskRepository } from "../db/repository.ts";
import { connectMcp, type McpClient } from "./client.ts";
import { selectedServers, type StoredServer } from "./library.ts";

const id = z.number().int().positive();
const frameSchema = z.union([
  z.object({ port: id.max(65535) }),
  z.object({ id, cancel: z.literal(true) }),
  z.object({ id, server: z.string(), method: z.literal("tools/list") }),
  z.object({
    id, server: z.string(), method: z.literal("tools/call"),
    tool: z.string(), args: z.record(z.string(), z.unknown()).default({}),
  }),
]);
type RequestFrame = Extract<z.infer<typeof frameSchema>, { server: string }>;
type Server = { config: StoredServer; client: McpClient };
type Report = (message: string) => Promise<void>;

async function dispatchMcp(
  repo: TaskRepository, userId: string, servers: Map<string, Server>,
  frame: RequestFrame, signal: AbortSignal, report: Report,
) {
  const server = servers.get(frame.server);
  if (!server) throw new Error("Unknown server");
  const { config, client } = server;
  const [active] = await selectedServers(repo, userId, [config]);
  signal.throwIfAborted();
  if (!active) throw new Error("Server access has been revoked");
  const tools = client.tools.filter(({ name }) => active.allowedTools.includes(name));
  if (frame.method === "tools/list") {
    return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  }
  if (!tools.some(({ name }) => name === frame.tool)) throw new Error("Tool not approved");
  const label = `MCP · ${config.name} / ${frame.tool}`;
  try {
    const result = await client.call(frame.tool, frame.args, signal);
    await report(label + (result.isError ? " failed" : " completed"));
    return result;
  } catch {
    await report(label + " failed");
    throw new Error("Tool call failed");
  }
}

// Every turn gets a fresh local URL and a dedicated E2B process. The VM can
// select a tool and its arguments, never the destination, headers or owner.
export async function withMcpTurn<T>(
  vm: SandboxManager, repo: TaskRepository, task: TaskRecord, lifetimeMs: number,
  signal: AbortSignal, report: Report, run: (endpoints: McpEndpoint[]) => Promise<T>,
  connect = connectMcp,
): Promise<T> {
  const { userId, mcpServers } = task;
  if (!userId || !mcpServers?.length) return run([]);
  const configs = await selectedServers(repo, userId, mcpServers);
  const servers = new Map<string, Server>();
  const key = crypto.randomUUID();
  const ready = Promise.withResolvers<number>();
  const active = new Map<number, AbortController>();
  let handle: Awaited<ReturnType<typeof startMcpRelay>> | undefined;
  let buffer = "";
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(lifetimeMs)]);
  let sends = Promise.resolve();

  async function forward(frame: RequestFrame, owner: string) {
    const request = new AbortController();
    const requestSignal = AbortSignal.any([request.signal, lifetime]);
    active.set(frame.id, request);
    try {
      const payload = await dispatchMcp(repo, owner, servers, frame, requestSignal, report)
        .then((result) => ({ result }), () => ({ error: { code: -32000, message: "MCP tool unavailable or access revoked." } }));
      if (requestSignal.aborted) return;
      const line = JSON.stringify({ id: frame.id, ...payload }) + "\n";
      // Serialize writes so simultaneous calls cannot interleave E2B stdin chunks.
      sends = sends.then(async () => {
        for (const chunk of line.match(/[^]{1,32768}/gu) ?? []) {
          if (lifetime.aborted || !handle) return;
          await handle.sendStdin(chunk);
        }
      });
      await sends;
    } finally {
      active.delete(frame.id);
    }
  }

  function receive(chunk: string) {
    if (lifetime.aborted) return;
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    if (buffer.length > 256 * 1024) return controller.abort();
    for (const line of lines) {
      if (line.length > 256 * 1024) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { continue; }
      const parsed = frameSchema.safeParse(raw);
      if (!parsed.success) continue;
      const frame = parsed.data;
      if ("port" in frame) ready.resolve(frame.port);
      else if ("cancel" in frame) active.get(frame.id)?.abort();
      else if (userId && !active.has(frame.id) && active.size < 12) {
        void forward(frame, userId).catch(() => controller.abort());
      }
    }
  }

  const stop = () => {
    ready.resolve(0);
    void handle?.kill().catch(() => false);
  };
  lifetime.addEventListener("abort", stop, { once: true });
  try {
    await Promise.all(configs.map(async (config) => {
      const client = await connect(config, lifetime).catch(() => null);
      if (!client) return;
      if (!client.tools.some(({ name }) => config.allowedTools.includes(name))) {
        await client.close();
        return;
      }
      servers.set(config.name, { config, client });
    }));
    if (servers.size < mcpServers.length) await report("Some MCP servers changed or are unavailable. Continuing without them.");
    signal.throwIfAborted();
    if (!servers.size) return await run([]);
    let port = 0;
    const timer = setTimeout(() => ready.resolve(0), 15_000);
    try {
      handle = await startMcpRelay(vm, key, lifetimeMs, receive);
      void handle.wait().then(() => ready.resolve(0), () => ready.resolve(0));
      port = await ready.promise;
    } catch {
      // An optional MCP connection should not prevent a coding task.
    } finally {
      clearTimeout(timer);
    }
    signal.throwIfAborted();
    if (!port) {
      controller.abort();
      await report("Could not start the MCP relay. Continuing without MCP tools.");
      return await run([]);
    }
    const endpoints = configs.filter(({ name }) => servers.has(name))
      .map(({ name }) => ({ name, url: `http://127.0.0.1:${port}/${key}/${name}` }));
    await report("MCP connected · " + endpoints.map(({ name }) => name).join(", "));
    return await run(endpoints);
  } finally {
    lifetime.removeEventListener("abort", stop);
    for (const request of active.values()) request.abort();
    await Promise.all([
      handle?.kill().catch(() => false),
      ...Array.from(servers.values(), ({ client }) => client.close()),
    ]);
    controller.abort();
  }
}
