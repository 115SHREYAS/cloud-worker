import assert from "node:assert/strict";
import { test } from "node:test";
import { mapClaudeSdkEvent, mapCodexSdkEvent } from "@cloud-worker/shared";
import { createSandboxOutput } from "./sandbox-output";

test("shows Codex commands, interleaved stderr, and their aggregated output", () => {
  const format = createSandboxOutput();
  const item = { id: "item_1", type: "command_execution", command: "bun test" };
  const start = mapCodexSdkEvent({ type: "item.started", item: { ...item, status: "in_progress" } }, "task");
  const finish = mapCodexSdkEvent({
    type: "item.completed",
    item: { ...item, status: "failed", aggregated_output: "test failed", exit_code: 2 },
  }, "task");
  assert.equal(start.map(format).join(""), "$ bun test\n");
  assert.equal(format({ type: "stderr", data: "warning\n", taskId: "task", timestamp: 1 }), "warning\n");
  assert.equal(finish.map(format).join(""), "test failed\n[exit 2]\n");
  assert.equal(finish.map(format).join(""), "");
});

test("matches Claude results to shell calls even when file reads finish first", () => {
  const format = createSandboxOutput();
  const events = [
    ...mapClaudeSdkEvent({ type: "assistant", message: { content: [
      { type: "tool_use", id: "a", name: "Bash", input: { command: "pwd" } },
      { type: "tool_use", id: "b", name: "Read", input: { file_path: "x" } },
    ] } }, "task"),
    ...mapClaudeSdkEvent({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "b", content: "file contents" },
      { type: "tool_result", tool_use_id: "a", content: "/workspace\n" },
    ] } }, "task"),
  ];
  assert.equal(events.map(format).join(""), "$ pwd\n/workspace\n");
});

test("keeps raw CLI chunks intact without echoing the worker's parsed copies", () => {
  const format = createSandboxOutput();
  const base = { taskId: "task", timestamp: 1, callId: "call_1774000000000_a2b3" };
  const data = "exec\npwd\n/workspace\n";
  assert.equal(format({ ...base, type: "stdout", data }), data);
  assert.equal(format({ ...base, type: "tool_call", tool: "bash", args: { command: "pwd" } }), "");
  assert.equal(format({ ...base, type: "tool_result", tool: "bash", output: "/workspace", isError: false }), "");
});
