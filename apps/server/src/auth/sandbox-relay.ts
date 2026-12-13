import { z } from "zod";
import { startTurnRelay, type ClaudeProxyConnection, type SandboxManager } from "@cloud-worker/sandbox";
import type { ClaudeInferenceProxy } from "./claude-inference-proxy.ts";

const frameSchema = z.union([
  z.object({ port: z.number().int().min(1).max(65535) }),
  z.object({ id: z.number().int(), cancel: z.literal(true) }),
  z.object({
    id: z.number().int(), path: z.enum(["/v1/messages", "/v1/messages/count_tokens"]),
    beta: z.boolean(), version: z.string().optional(), features: z.string().optional(), body: z.string(),
  }),
]);

export async function withSandboxRelay<T>(
  vm: SandboxManager, proxy: ClaudeInferenceProxy, connection: ClaudeProxyConnection,
  lifetimeMs: number, run: (local: ClaudeProxyConnection) => Promise<T>,
) {
  const ready = Promise.withResolvers<number>();
  const active = new Map<number, AbortController>();
  let buffer = "";
  const handle = await startTurnRelay(vm, connection.token, lifetimeMs, (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const parsed = frameSchema.safeParse(JSON.parse(line));
      if (!parsed.success) continue;
      const frame = parsed.data;
      if ("port" in frame) ready.resolve(frame.port);
      else if ("cancel" in frame) active.get(frame.id)?.abort();
      else void forward(frame).catch(() => handle.kill().catch(() => false));
    }
  });

  async function forward(frame: Extract<z.infer<typeof frameSchema>, { body: string }>) {
    const controller = new AbortController();
    const { id } = frame;
    active.set(id, controller);
    const send = (packet: object) => handle.sendStdin(JSON.stringify({ id, ...packet }) + "\n");
    try {
      const url = new URL(connection.baseUrl + frame.path);
      if (frame.beta) url.searchParams.set("beta", "true");
      const headers = new Headers({ Authorization: "Bearer " + connection.token, "content-type": "application/json" });
      if (frame.version) headers.set("anthropic-version", frame.version);
      if (frame.features) headers.set("anthropic-beta", frame.features);
      const response = await proxy.forward(new Request(url.href, {
        method: "POST", headers, body: Buffer.from(frame.body, "base64"), signal: controller.signal,
      }), url);
      await send({ status: response.status, headers: Object.fromEntries(response.headers) });
      if (response.body) {
        for await (const chunk of response.body) {
          await send({ data: Buffer.from(chunk).toString("base64") });
        }
      }
    } catch {
      if (!controller.signal.aborted) await send({ failed: true });
    } finally {
      active.delete(id);
      if (!controller.signal.aborted) await send({ end: true });
    }
  }

  const timer = setTimeout(() => ready.reject(new Error("The sandbox relay did not start.")), 15_000);
  void handle.wait().catch(() => ready.reject(new Error("The sandbox relay stopped.")));
  try {
    const port = await ready.promise;
    return await run({ ...connection, baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    clearTimeout(timer);
    for (const controller of active.values()) controller.abort();
    await handle.kill().catch(() => false);
  }
}
