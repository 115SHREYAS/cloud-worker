import { expect, test } from "bun:test";
import { MemoryEventBus } from "../events/event-bus.ts";
import { createServer, serveDatabaseUnavailable } from "../server.ts";
import { DatabaseQuotaError, MemoryTaskRepository } from "./repository.ts";
import { connectForStartup } from "./startup.ts";

test("quota recovery keeps health and writes unavailable until the repository is ready", async () => {
  const standby = serveDatabaseUnavailable(0);
  const url = `http://127.0.0.1:${standby.port}`;
  const delays: number[] = [];
  try {
    const repo = await connectForStartup(async () => {
      if (delays.length < 6) throw new DatabaseQuotaError("quota");
      return new MemoryTaskRepository();
    }, async (delay) => {
      delays.push(delay);
      const health = await fetch(url + "/health");
      expect(health.status).toBe(503);
      expect(health.headers.get("Retry-After")).toBeTruthy();
      const write = await fetch(url + "/api/tasks", { method: "POST" });
      expect(write.status).toBe(503);
    });
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    createServer({
      repo, eventBus: new MemoryEventBus(),
      queue: { enqueue: async () => {}, cancel: async () => false, close: async () => {} },
    }, standby);
    expect((await fetch(url + "/health")).status).toBe(200);
    expect((await fetch(url + "/api/tasks", { method: "POST" })).status).toBe(401);
  } finally {
    await standby.stop(true);
  }
});

test("invalid credentials and schema errors still fail startup", async () => {
  for (const message of ["password authentication failed", "permission denied for schema public"]) {
    await expect(connectForStartup(
      async () => { throw new Error(message); },
      async () => { throw new Error("unexpected retry"); },
    )).rejects.toThrow(message);
  }
});
