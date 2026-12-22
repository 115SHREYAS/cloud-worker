import { expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelOption } from "@cloud-worker/shared";
import { MemoryTaskRepository } from "../db/repository.ts";
import { MemoryEventBus } from "../events/event-bus.ts";
import { DirectTaskQueue } from "../queue/task-queue.ts";
import { TaskWorker } from "../queue/task-worker.ts";
import { createSessionToken } from "../security/session.ts";
import { createServer } from "../server.ts";

it("discovers Codex models per user and session, without mixing in host or fallback models", async () => {
  const repo = new MemoryTaskRepository();
  const eventBus = new MemoryEventBus();
  const homes: string[] = [];
  const credentials: string[] = [];
  const server = createServer({
    port: 0, repo, eventBus, queue: new DirectTaskQueue(new TaskWorker(repo, eventBus)),
    async refreshCodexCatalog(home) {
      homes.push(home);
      const auth = await readFile(join(home, "auth.json"), "utf8");
      credentials.push(auth);
      const account = JSON.parse(auth).tokens.account_id;
      if (account === "offline") return;
      const live = {
        visibility: "list", slug: `gpt-${account}`, display_name: "New model",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "unknown" }, { effort: "xhigh" }],
        default_reasoning_level: "xhigh",
      };
      const hidden = { ...live, visibility: "hide", slug: "gpt-5.5" };
      const models = account === "empty" ? [hidden] : [live, hidden, live, { slug: "invalid" }];
      await writeFile(join(home, "models_cache.json"), JSON.stringify({ models }));
    },
  });
  const connect = (user: string, account: string) => repo.saveAuthSession("codex", JSON.stringify({
    tokens: { id_token: "id", access_token: "access", account_id: account, refresh_token: "private-refresh" },
  }), user);
  async function models(sub: string, query = "?harness=codex") {
    const token = createSessionToken({ sub, username: sub, email: "", avatarUrl: "" });
    const response = await fetch(new URL("/api/models" + query, server.url), {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { models: ModelOption[] };
    return body.models.filter(model => model.provider === "codex");
  }
  try {
    await connect("a", "plus");
    await connect("b", "other");
    const [a, same, b] = await Promise.all([models("a"), models("a", ""), models("b")]);
    expect(a).toEqual(same);
    expect(a.map(m => m.id)).toEqual(["gpt-plus", "codex"]);
    expect(a[0]).toMatchObject({ supportedEfforts: ["low", "xhigh"], defaultEffort: "xhigh" });
    expect(b.map(m => m.id)).toEqual(["gpt-other", "codex"]);
    expect(await models("a")).toEqual(a);
    expect(homes).toHaveLength(2);
    expect(new Set(homes).size).toBe(2);
    expect(credentials.join("")).not.toContain("private-refresh");

    await connect("a", "new");
    expect((await models("a"))[0]?.id).toBe("gpt-new");
    await connect("a", "empty");
    expect((await models("a")).map(m => m.id)).toEqual(["codex"]);
    await connect("a", "offline");
    const fallback = await models("a");
    expect(fallback.some(m => m.badge === "Fallback")).toBe(true);
    expect(fallback.some(m => m.requiresApiKey)).toBe(false);
    await repo.saveAuthSession("codex", "key", "a", "api_key");
    expect((await models("a")).some(m => m.requiresApiKey)).toBe(true);
    await repo.deleteAuthSession("codex", "a");
    expect((await models("a")).some(m => m.id === "gpt-new")).toBe(false);
    expect(homes).toHaveLength(5);
    expect(homes.some(home => existsSync(home))).toBe(false);
  } finally {
    server.stop(true);
  }
});
