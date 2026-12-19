import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cloud-worker/shared";
import { runGrokBuild } from "./grok-build";
import type { SandboxManager } from "./sandbox";

const secret = "fixture-only-grok-secret";
const model = "grok-4.7";

test("Grok SDK runner streams events, restores exact sessions and never retries a submitted turn", async () => {
  const home = await mkdtemp(join(tmpdir(), "cw-grok-"));
  try {
    const sdk = join(home, "node_modules", "@cursor", "sdk");
    await mkdir(sdk, { recursive: true });
    await copyFile(new URL("./agent/grok-build-runner.mjs", import.meta.url), join(home, "runner.mjs"));
    await writeFile(join(sdk, "package.json"), '{"type":"module","main":"index.js"}');
    await writeFile(join(sdk, "index.js"), `
      import assert from "node:assert/strict";
      import { appendFileSync } from "node:fs";
      const log = (name) => appendFileSync("calls", name + "\\n");
      function open(options) {
        assert.equal(options.apiKey, "${secret}");
        assert.equal(options.model.id, "${model}");
        assert.equal(options.local.cwd, "/workspace");
        assert.deepEqual(options.local.settingSources, []);
        assert.equal(options.local.sandboxOptions.enabled, true);
        assert(!options.tools.includes("mcp") && !options.tools.includes("task"));
        return {
          agentId: "agent-123", close() {},
          async send(prompt, { signal }) {
            log("send");
            assert(signal instanceof AbortSignal);
            return {
              async *stream() {
                yield { type: "thinking", text: "Testing" };
                const assistant = text => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
                yield assistant("Checking ");
                if (prompt.endsWith("fail")) await new Promise(resolve => setTimeout(resolve, 300));
                yield assistant("tests.");
                if (prompt.endsWith("fail")) throw new Error(options.apiKey);
                const event = { type: "tool_call", call_id: "1", name: "shell" };
                yield { ...event, status: "running", args: { command: "bun test" } };
                yield { ...event, status: "completed", result: { status: "success", value: { exitCode: 0, stdout: "passed" } } };
                yield assistant("Done " + options.apiKey);
              },
              async wait() {
                return { status: "finished", result: "Done " + options.apiKey,
                  usage: { inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4, totalTokens: 10 } };
              },
            };
          },
        };
      }
      export const Agent = {
        create(options) { log("create"); return open(options); },
        resume(id, options) {
          log("resume " + id);
          if (id !== "agent-123") throw new Error("missing checkpoint");
          return open(options);
        },
      };
    `);
    function run(continued: boolean, prompt = "test") {
      const result = spawnSync("node", ["runner.mjs"], {
        cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 4_000,
        input: JSON.stringify({ model, apiKey: secret, prompt, continued }) + "\n",
      });
      expect(result.status).toBe(prompt === "fail" ? 1 : 0);
      expect(result.stderr + result.stdout).not.toContain(secret);
      return result.stdout.trim().split("\n").map((line) => JSON.parse(line.slice(4)));
    }
    const events = run(false);
    expect(events.map((event) => event.type)).toEqual(["thought", "agent_message", "tool_call", "tool_result", "agent_message", "usage"]);
    expect(events[1].message).toBe("Checking tests.");
    expect(events[3]).toMatchObject({ tool: "bash", output: "passed", exitCode: 0, isError: false });
    expect(events[5]).toMatchObject({ inputTokens: 6, cachedInputTokens: 2, outputTokens: 4, totalTokens: 10 });
    expect(run(true).at(-2).message).toBe("Done [redacted]");
    await writeFile(join(home, "agent-id"), "stale");
    expect(run(true)[0].message).toContain("could not restore");
    await writeFile(join(home, "agent-id"), "bc-hosted");
    expect(run(true)[0].message).toContain("could not restore");
    expect(run(true, "fail").slice(-3)).toMatchObject([
      { type: "agent_message", message: "Checking ", append: false },
      { type: "agent_message", message: "tests.", append: true },
      { type: "error" },
    ]);
    expect((await readFile(join(home, "calls"), "utf8")).trim().split("\n")).toEqual([
      "create", "send", "resume agent-123", "send", "resume stale", "create", "send", "create", "send", "resume agent-123", "send",
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Grok cancels the active SDK turn and does not expose raw process errors", async () => {
  const controller = new AbortController();
  const received: string[] = [];
  let killed = false;
  const sandbox = { sandbox: { commands: {
    async run() {
      return {
        async sendStdin(data: string) { received.push(data); },
        async wait() { controller.abort(new Error("cancelled")); throw new Error(secret); },
        async kill() { killed = true; },
      };
    },
  } } } as unknown as SandboxManager;
  const config = { provider: "grok-build" as const, apiKey: secret, model, signal: controller.signal };
  await expect(runGrokBuild(sandbox, config, "run tests", true)).rejects.toThrow("cancelled");
  expect(received[1]).toBe("cancel\n");
  expect(killed).toBe(true);
  await expect(runGrokBuild(sandbox, { ...config, model: "auto" }, "run tests", true)).rejects.toThrow("Invalid");
  expect(received).toHaveLength(2);
});

test("Grok credentials travel over stdin only and only allowed events reach the timeline", async () => {
  const events: StreamEvent[] = [];
  const sandbox = { sandbox: { commands: {
    async run(command: string, options: { onStdout(chunk: string): Promise<void> }) {
      expect(command + JSON.stringify(options)).not.toContain(secret);
      return {
        async sendStdin(data: string) { expect(JSON.parse(data).apiKey).toBe(secret); },
        async wait() {
          await options.onStdout('log\nCWG {"type":"done"}\nCWG {"type":"agent_message","mess');
          await options.onStdout('age":"Do"}\nCWG {"type":"agent_message","append":true,"message":"ne"}\n');
          return { exitCode: 0 };
        },
      };
    },
  } } } as unknown as SandboxManager;
  const result = await runGrokBuild(sandbox, {
    provider: "grok-build", apiKey: secret, model, taskId: "task", onEvent: (value) => { events.push(...value); },
  }, "run tests", false);
  expect(result.stdout).toBe("Done");
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ type: "agent_message", append: true, message: "ne", taskId: "task" });
});
