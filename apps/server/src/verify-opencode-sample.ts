import assert from "node:assert/strict";
import { OPENCODE_DIR, OPENCODE_SAMPLE_MODEL } from "@cloud-worker/sandbox";
import { SAMPLE_REPO, TaskSchema, type StreamEvent } from "@cloud-worker/shared";
import { z } from "zod";
import { loadConfig } from "./config/env.ts";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import { DirectTaskQueue } from "./queue/task-queue.ts";
import { TaskWorker } from "./queue/task-worker.ts";
import { createSessionToken } from "./security/session.ts";
import { createServer } from "./server.ts";

// Run from the workspace root with bun apps/server/src/verify-opencode-sample.ts.
const config = loadConfig();
assert(config.E2B_API_KEY, "E2B_API_KEY is required for a real smoke run.");
assert(config.OPENCODE_E2B_TEMPLATE, "Set OPENCODE_E2B_TEMPLATE to an E2B template with at least 1 GiB of RAM.");
const repo = new MemoryTaskRepository();
const releaseWarmStatus = Promise.withResolvers<void>();
const eventBus = new class extends MemoryEventBus {
  override async publish(event: StreamEvent) {
    await super.publish(event);
    // Hold the worker in the status transition while we submit a follow-up.
    if (event.type === "status" && event.status === "waiting_input" && (await repo.getTask(event.taskId))?.currentTurn === 2) {
      await releaseWarmStatus.promise;
    }
  }
}();
const worker = new TaskWorker(repo, eventBus, undefined, config.MAX_TASK_DURATION_MS, config.E2B_API_KEY, undefined, config.OPENCODE_E2B_TEMPLATE);
const queue = new DirectTaskQueue(worker);
const server = createServer({ port: 0, repo, eventBus, queue, worker, enableOpenCodeSample: true });
const token = createSessionToken({ sub: "opencode-smoke", username: "opencode-smoke", email: "smoke@example.test", avatarUrl: "" });
const headers = { Cookie: `cw_session=${token}`, "Content-Type": "application/json" };
const taskResponse = z.object({ task: TaskSchema });

async function waitForTask(taskId: string, complete: (task: z.infer<typeof TaskSchema>) => boolean) {
  const deadline = Date.now() + 240_000;
  let lastStatus: string | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(new URL(`/api/tasks/${taskId}`, server.url), { headers });
    assert.equal(response.status, 200);
    const { task } = taskResponse.parse(await response.json());
    const status = `${task.status} (turn ${task.currentTurn ?? 0})`;
    if (status !== lastStatus) console.log(status);
    lastStatus = status;
    assert.notEqual(task.status, "awaiting_auth", "OpenCode must run without provider sign-in.");
    assert.notEqual(task.status, "failed", task.error ?? "The OpenCode task failed.");
    assert.notEqual(task.status, "cancelled");
    if (complete(task)) return task;
    await Bun.sleep(1000);
  }
  throw new Error(`Timed out waiting for task ${taskId}. Last status was ${lastStatus ?? "unknown"}.`);
}

let taskId: string | undefined;
try {
  const tasksUrl = new URL("/api/tasks", server.url);
  const body = JSON.stringify({
    repo: SAMPLE_REPO,
    harness: "opencode",
    prompt: "Edit greeting.mjs so greet accepts an optional second argument for a custom greeting, preserving the default. Add a test for greet('Avery', 'Hi'), then run exactly node --test. Remember the word granite for my next prompt. Do not put the word in a file.",
  });
  assert.equal((await fetch(tasksUrl, { method: "POST", body })).status, 401);
  const created = await fetch(tasksUrl, { method: "POST", headers, body });
  assert.equal(created.status, 201);
  const { task } = taskResponse.parse(await created.json());
  taskId = task.id;
  assert.equal(task.model, OPENCODE_SAMPLE_MODEL);
  console.log("Created the authenticated OpenCode sample task.");

  const first = await waitForTask(taskId, (task) => task.status === "waiting_input" && task.currentTurn === 1);
  assert(first.sandboxId);
  assert(first.diff);
  assert(first.diff.includes("diff --git a/greeting.mjs"));
  assert(first.diff.includes("diff --git a/greeting.test.mjs"));
  const sandbox = worker.getActiveSandbox(taskId);
  assert(sandbox);
  const sessionId = (await sandbox.readFile(`${OPENCODE_DIR}/session-id`)).trim();
  assert(sessionId);
  console.log("Turn 1 published the greeting and test diff and entered the warm window.");

  const promptUrl = new URL(`/api/tasks/${taskId}/prompt`, server.url);
  const followUp = await fetch(promptUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "Include the exact word I asked you to remember in your reply. Update README.md with a custom greeting example, then run exactly node --test." }),
  });
  assert.equal(followUp.status, 200);
  const second = await waitForTask(taskId, (task) => task.status === "waiting_input" && task.currentTurn === 2);
  assert.equal(second.sandboxId, first.sandboxId);
  assert.equal((await sandbox.readFile(`${OPENCODE_DIR}/session-id`)).trim(), sessionId);
  assert(second.diff);
  assert(second.diff.includes("diff --git a/README.md"));
  assert(second.diff.includes("diff --git a/greeting.test.mjs"));
  const test = await sandbox.exec("node --test");
  assert.equal(test.exitCode, 0, test.stderr);
  assert.match(test.stdout, /# pass [2-9]/);

  const events = await repo.getLogs(taskId);
  assert(!events.some((event) => event.type === "status" && event.status === "awaiting_auth"));
  assert(events.some((event) => event.type === "tool_call" && event.tool === "bash" && event.args.command === "node --test"));
  assert(events.some((event) => event.type === "tool_call" && event.tool === "write_file" && String(event.args.path).endsWith("greeting.mjs")));
  assert(events.some((event) => event.type === "tool_result" && event.tool === "bash" && event.exitCode === 0 && /# pass [2-9]/.test(event.output)));
  assert(events.some((event) => event.type === "diff" && event.diff.includes("diff --git a/README.md")));
  const messages = events.filter((event) => event.type === "agent_message");
  assert.match(messages.at(-1)?.message ?? "", /\bgranite\b/i);
  console.log("Turn 2 resumed the same session, recalled the first prompt, passed the tests, and published the cumulative diff.");

  const restore = await sandbox.exec("git restore --source=main -- README.md greeting.mjs greeting.test.mjs");
  assert.equal(restore.exitCode, 0, restore.stderr);
  const pending = await fetch(promptUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt: "Run exactly node --test and report the result. Leave all files as they are." }),
  });
  assert.equal(pending.status, 200);
  assert.equal(z.object({ queued: z.boolean() }).parse(await pending.json()).queued, false);
  releaseWarmStatus.resolve();
  const third = await waitForTask(taskId, (task) => task.status === "waiting_input" && task.currentTurn === 3);
  assert.equal(third.diff, "");
  assert((await repo.getLogs(taskId)).some((event) => event.type === "diff" && event.diff === ""));
  console.log("Turn 3 accepted a follow-up during the warm transition and cleared the cumulative diff after the revert.");

  const finish = await fetch(new URL(`/api/tasks/${taskId}/finish`, server.url), { method: "POST", headers });
  assert.equal(finish.status, 200);
  await waitForTask(taskId, (task) => task.status === "completed");
  taskId = undefined;
} finally {
  releaseWarmStatus.resolve();
  if (taskId) {
    await queue.cancel(taskId);
  }
  await queue.close();
  await eventBus.close();
  server.stop();
}
