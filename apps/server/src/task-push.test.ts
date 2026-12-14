import { expect, test } from "bun:test";
import * as webPush from "web-push";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { createServer } from "./server.ts";
import { createSessionToken } from "./security/session.ts";
import { TaskPush, withTaskPush } from "./task-push.ts";

const vapid = { ...webPush.generateVAPIDKeys(), subject: "mailto:fixture@example.com" };
const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/device",
  keys: { p256dh: webPush.generateVAPIDKeys().publicKey, auth: Buffer.alloc(16).toString("base64url") },
};

test("subscription management is authenticated and scoped to the signed-in device owner", async () => {
  const repo = new MemoryTaskRepository();
  const server = createServer({
    port: 0,
    repo,
    eventBus: new MemoryEventBus(),
    taskPush: new TaskPush(repo, vapid),
    queue: { enqueue: async () => {}, cancel: async () => false, close: async () => {} },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const token = (sub: string) => createSessionToken({ sub, username: sub, email: "", avatarUrl: "" });
  const request = (user: string, data: object, path = "push") => fetch(`${origin}/api/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token(user)}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const query = { action: "status", endpoint: subscription.endpoint };
  try {
    expect((await fetch(`${origin}/api/push`)).status).toBe(401);
    expect((await request("owner", { action: "enable", subscription: { ...subscription, endpoint: "https://127.0.0.1/push" } })).status).toBe(400);
    expect(await (await request("owner", { action: "enable", subscription })).json()).toEqual({ enabled: true });
    expect(await (await request("other", query)).json()).toEqual({ enabled: false });
    await request("other", { ...query, action: "disable" });
    expect(await (await request("owner", query)).json()).toEqual({ enabled: true });
    await request("owner", { pushEndpoint: subscription.endpoint }, "auth/logout");
    expect(await (await request("owner", query)).json()).toEqual({ enabled: false });
  } finally {
    server.stop(true);
    await repo.close();
  }
}, 15_000);

test("task events notify only the owner and remove expired subscriptions", async () => {
  const repo = new MemoryTaskRepository();
  const task = await repo.createTask("mobile-task", {
    repo: { owner: "owner", repo: "repo", branch: "main" }, model: "codex", prompt: "Private task prompt",
  }, "agent/mobile-task", "owner");
  await repo.savePushSubscription("owner", subscription);
  const otherDevice = { ...subscription, endpoint: "https://web.push.apple.com/device" };
  await repo.savePushSubscription("other", otherDevice);

  let reportDelivery: (payload: string) => void = () => {};
  const delivery = new Promise<string>((resolve) => { reportDelivery = resolve; });
  const notify = new TaskPush(repo, vapid, async (device, payload) => {
    expect(device.endpoint).toBe(subscription.endpoint);
    reportDelivery(String(payload));
    return { statusCode: 201, body: "", headers: {} };
  });
  const bus = withTaskPush(new MemoryEventBus(), notify);
  await repo.updateTask(task.id, { status: "waiting_input" });
  const event = { type: "status", taskId: task.id, status: "waiting_input", timestamp: Date.now() } as const;
  await bus.publish(event);
  expect(JSON.parse(await delivery)).toEqual({
    taskId: task.id, body: "A task turn finished. You can review it or send a follow-up.",
  });

  const expired = new TaskPush(repo, vapid, async () => {
    throw new webPush.WebPushError("Expired", 410, {}, "", subscription.endpoint);
  });
  await expired.notify(event);
  expect(await repo.listPushSubscriptions("owner")).toEqual([]);
  expect(await repo.listPushSubscriptions("other")).toHaveLength(1);
});
