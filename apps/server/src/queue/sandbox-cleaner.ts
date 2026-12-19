import { SandboxManager } from "@cloud-worker/sandbox";
import type { TaskRepository } from "../db/repository";
import type { EventBus } from "../events/event-bus";
import type { TaskQueue } from "./task-queue";

export interface SandboxScavengerOptions {
  repo: TaskRepository;
  eventBus: EventBus;
  pollIntervalMs?: number;
  maxTaskDurationMs?: number;
  apiKey?: string;
}

export class SandboxScavenger {
  private timer?: ReturnType<typeof setInterval>;
  private readonly repo: TaskRepository;
  private readonly eventBus: EventBus;
  private readonly pollIntervalMs: number;
  private readonly maxTaskDurationMs: number;
  private readonly apiKey?: string;
  private running = false;
  private idleUntil = 0;

  constructor(options: SandboxScavengerOptions) {
    this.repo = options.repo;
    this.eventBus = options.eventBus;
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.maxTaskDurationMs = options.maxTaskDurationMs ?? 900_000; // 15 minutes default
    this.apiKey = options.apiKey ?? process.env.E2B_API_KEY;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (Date.now() < this.idleUntil) return;
      this.reconcile().catch((err) => {
        console.error("[sandbox-scavenger] Error during orphan sandbox reconciliation:", err);
      });
    }, this.pollIntervalMs);
  }

  // New tasks and cold resumes are persisted before enqueue. Wake even if the
  // queue rejects a job, so the pending row still gets a timeout check.
  public watch(queue: TaskQueue): TaskQueue {
    return {
      enqueue: (id, resumedAt) => {
        this.idleUntil = 0;
        return queue.enqueue(id, resumedAt);
      },
      cancel: (id, resumedAt) => queue.cancel(id, resumedAt),
      close: () => queue.close(),
    };
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  public async reconcile(): Promise<{ timedOutTasks: number; terminatedSandboxes: number }> {
    if (this.running) return { timedOutTasks: 0, terminatedSandboxes: 0 };
    this.running = true;

    let timedOutTasks = 0;
    let terminatedSandboxes = 0;

    try {
      // Hourly safety sweep for work from other instances. Set the deadline
      // before awaiting the query so a concurrent enqueue can clear it.
      this.idleUntil = Date.now() + 60 * 60_000;
      const activeTasks = await this.repo.listActiveTasks(100);
      if (activeTasks.length) this.idleUntil = 0;
      const now = Date.now();

      for (const task of activeTasks) {
        const referenceTimeMs = new Date(task.updatedAt || task.createdAt).getTime();
        const durationMs = now - referenceTimeMs;

        // Pending tasks get double allowance before considered dead in queue
        const thresholdMs = task.status === "pending" ? this.maxTaskDurationMs * 2 : this.maxTaskDurationMs;

        // Check if task has exceeded maximum permitted lifetime
        if (durationMs > thresholdMs) {
          console.warn(
            `[sandbox-scavenger] Task ${task.id} (${task.status}) exceeded duration limit (${Math.round(durationMs / 1000)}s > ${Math.round(thresholdMs / 1000)}s). Terminating.`,
          );

          // 1. Terminate sandbox if sandboxId is recorded
          if (task.sandboxId) {
            try {
              const sandbox = await SandboxManager.connect(task.sandboxId, this.apiKey);
              await sandbox.destroy();
              terminatedSandboxes++;
            } catch (destroyErr) {
              console.warn(`[sandbox-scavenger] Failed to kill sandbox ${task.sandboxId}:`, destroyErr);
            }
          }

          // 2. Mark task failed due to timeout
          const timeoutMessage = `Task timed out after ${Math.round(durationMs / 1000)}s (exceeded maximum limit)`;
          await this.repo.updateTask(task.id, {
            status: "failed",
            error: timeoutMessage,
            completedAt: new Date().toISOString(),
          });

          await this.eventBus.publish({
            type: "status",
            taskId: task.id,
            resumedAt: task.resumedAt,
            status: "failed",
            message: timeoutMessage,
            timestamp: now,
          });

          await this.eventBus.publish({
            type: "error",
            taskId: task.id,
            resumedAt: task.resumedAt,
            message: timeoutMessage,
            timestamp: now,
          });

          timedOutTasks++;
        }
      }
    } catch (error) {
      this.idleUntil = 0;
      throw error;
    } finally {
      this.running = false;
    }

    return { timedOutTasks, terminatedSandboxes };
  }
}
