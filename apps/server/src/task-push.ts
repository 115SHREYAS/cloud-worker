import { createHash } from "node:crypto";
import * as webPush from "web-push";
import { PushEndpointSchema, type StreamEvent } from "@cloud-worker/shared";
import type { TaskRepository } from "./db/repository.ts";
import type { EventBus } from "./events/event-bus.ts";

const messages = {
  waiting_input: "A task turn finished. You can review it or send a follow-up.",
  completed: "A task completed. Tap to view the result.",
  failed: "A task failed. Tap to view its details.",
} as const;

export class TaskPush {
  constructor(
    private readonly repo: TaskRepository,
    private readonly vapidDetails: webPush.VapidKeys & { subject: string },
    private readonly send = webPush.sendNotification,
  ) {}

  get publicKey() {
    return this.vapidDetails.publicKey;
  }

  async notify(event: StreamEvent): Promise<void> {
    if (event.type !== "status") return;
    const { taskId, status } = event;
    if (status !== "waiting_input" && status !== "completed" && status !== "failed") return;

    const task = await this.repo.getTask(taskId);
    if (!task?.userId || task.status !== status) return;
    const userId = task.userId;
    const subscriptions = await this.repo.listPushSubscriptions(userId);
    const topic = createHash("sha256").update(taskId).digest("base64url").slice(0, 32);
    const payload = JSON.stringify({ body: messages[status], taskId });

    await Promise.all(subscriptions.map(async ({ endpoint, keys, revision }) => {
      if (!PushEndpointSchema.safeParse(endpoint).success) return;
      try {
        await this.send({ endpoint, keys }, payload, {
          vapidDetails: this.vapidDetails,
          TTL: status === "waiting_input" ? 600 : 3600,
          timeout: 5_000,
          topic,
        });
      } catch (error) {
        if (error instanceof webPush.WebPushError && (error.statusCode === 404 || error.statusCode === 410)) {
          await this.repo.removePushSubscription(userId, endpoint, revision);
          return;
        }
        console.warn("[push] Task notification delivery failed", error instanceof webPush.WebPushError ? error.statusCode : undefined);
      }
    }));
  }
}

export function withTaskPush(bus: EventBus, push: TaskPush): EventBus {
  return {
    async publish(event) {
      // Delivery runs independently of task execution and the live event stream.
      void push.notify(event).catch(() => console.warn("[push] Could not process task notification"));
      await bus.publish(event);
    },
    subscribe: (taskId, handler) => bus.subscribe(taskId, handler),
    close: () => bus.close(),
  };
}
