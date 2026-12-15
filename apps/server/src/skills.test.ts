import { expect, test } from "bun:test";
import { SkillListSchema } from "@cloud-worker/shared";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { createSessionToken } from "./security/session.ts";
import { createServer } from "./server.ts";
import { loadSkills } from "./skills.ts";

const data = Buffer.from("---\nname: review\ndescription: Check a patch\n---\nPrivate instructions").toString("base64");
const skill = { enabled: true, files: [{ path: "SKILL.md", data }] };

test("skills are private, encrypted, versioned, and limited to authenticated tasks", async () => {
  const repo = new MemoryTaskRepository();
  const queued: string[] = [];
  const server = createServer({
    port: 0, repo, eventBus: new MemoryEventBus(),
    queue: { enqueue: async (id) => { queued.push(id); }, cancel: async () => false, close: async () => {} },
  });
  function request(user?: string, body?: unknown, path = "skills") {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (user) headers.set("Authorization", "Bearer " + createSessionToken({
      sub: user, username: user, email: user + "@example.com", avatarUrl: "",
    }));
    return fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers,
    });
  }
  try {
    const upload = { action: "import", skills: [skill], revision: null };
    expect((await request()).status).toBe(401);
    expect((await request(undefined, upload)).status).toBe(401);
    expect((await request("alice", { ...upload, skills: [
      { ...skill, files: [...skill.files, { path: "../config.toml", data }] },
    ] })).status).toBe(400);
    const response = await request("alice", upload);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(data);
    const { revision, skills } = SkillListSchema.parse(JSON.parse(text));
    if (!revision) throw new Error("Missing skill revision after upload");
    expect(skills).toEqual([{ name: "review", description: "Check a patch", fileCount: 1, enabled: true }]);
    expect(JSON.stringify(await repo.getSkillLibrary("alice"))).not.toContain(data);
    expect((await loadSkills(repo, "alice")).skills[0]?.files).toEqual(skill.files);
    expect(await (await request("bob")).json()).toEqual({ revision: null, skills: [] });
    expect((await request("bob", { action: "remove", revision, name: "review" })).status).toBe(409);
    expect((await request("alice", upload)).status).toBe(409);

    const input = { repo: { owner: "test", repo: "project", branch: "main" }, prompt: "Review changes", model: "codex" };
    for (const user of ["alice", "bob"]) {
      const task = await request(user, { ...input, skillRevision: revision }, "tasks");
      expect(task.status).toBe(201);
      expect(await task.text()).not.toContain(data);
    }
    expect((await repo.getTask(queued[0] ?? ""))?.skillRevision).toBe(revision);
    expect((await repo.getTask(queued[1] ?? ""))?.skillRevision).toBeUndefined();
    expect((await repo.createTask("webhook", input, "branch", "alice")).skillRevision).toBeUndefined();

    const toggle = await request("alice", { action: "toggle", revision, name: "review", enabled: false });
    const changed = SkillListSchema.parse(await toggle.json());
    expect(changed.skills[0]?.enabled).toBe(false);
    expect(changed.revision).not.toBe(revision);
    const removed = await request("alice", { action: "remove", revision: changed.revision, name: "review" });
    expect(SkillListSchema.parse(await removed.json()).skills).toEqual([]);
  } finally {
    await server.stop(true);
  }
});
