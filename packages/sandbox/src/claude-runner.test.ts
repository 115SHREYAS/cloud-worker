import { describe, it, expect } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  parseClaudeRunnerLine,
  mapClaudeSdkEvent,
  summarizeClaudeUsage,
  type StreamEvent,
} from "@cloud-worker/shared";
import {
  CLAUDE_RUNNER_DIR,
  CLAUDE_RUNNER_SCRIPT,
  CLAUDE_SESSION_FILE,
  CLAUDE_SDK_VERSION,
  ensureClaudeSdkRunner,
} from "./claude-runner-setup";

describe("Claude Runner Setup & Protocol Integration (@cloud-worker/sandbox)", () => {
  it("verifies constants for the in-VM Claude SDK runner", () => {
    expect(CLAUDE_RUNNER_DIR).toBe(`/home/user/.cloud-worker/claude-runner-${CLAUDE_SDK_VERSION}`);
    expect(CLAUDE_RUNNER_SCRIPT).toBe(`${CLAUDE_RUNNER_DIR}/runner.mjs`);
    expect(CLAUDE_SESSION_FILE).toBe("/home/user/.cloud-worker/claude-session-id");
  });

  it("verifies the runner source script can be read and is valid JavaScript", async () => {
    const url = new URL("./agent/claude-runner.mjs", import.meta.url);
    const source = await readFile(url, "utf8");
    expect(source.length).toBeGreaterThan(500);
    expect(source).toContain("@anthropic-ai/claude-agent-sdk");
    expect(source).toContain("query({ prompt, options");
    expect(source).toContain("CW1 ");
    expect(source).toContain("CW_SESSION_FILE");
    expect(source).toContain("options.resume");
  });

  it("handles fast-path in ensureClaudeSdkRunner when runner and package exist", async () => {
    const mockSandbox = {
      exec: async (cmd: string) => {
        if (cmd.includes("test -f") && cmd.includes("test -d")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      },
      makeDir: async () => {},
      writeFile: async () => {},
    } as any;

    const ready = await ensureClaudeSdkRunner(mockSandbox);
    expect(ready).toBe(true);
  });

  it("handles full installation in ensureClaudeSdkRunner", async () => {
    const writtenFiles: Record<string, string> = {};
    const madeDirs: string[] = [];

    const mockSandbox = {
      exec: async (cmd: string) => {
        if (cmd.includes("test -f")) {
          return { exitCode: 1, stdout: "", stderr: "file not found" };
        }
        if (cmd.includes("npm install")) {
          return { exitCode: 0, stdout: "added 1 package", stderr: "" };
        }
        if (cmd.includes("import('@anthropic-ai/claude-agent-sdk')")) {
          return { exitCode: 0, stdout: "SDK_OK\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      makeDir: async (dir: string) => {
        madeDirs.push(dir);
      },
      writeFile: async (path: string, content: string) => {
        writtenFiles[path] = content;
      },
    } as any;

    const ready = await ensureClaudeSdkRunner(mockSandbox);
    expect(ready).toBe(true);
    expect(madeDirs).toContain(CLAUDE_RUNNER_DIR);
    expect(writtenFiles[`${CLAUDE_RUNNER_DIR}/package.json`]).toContain("@anthropic-ai/claude-agent-sdk");
    expect(writtenFiles[CLAUDE_RUNNER_SCRIPT]).toContain("@anthropic-ai/claude-agent-sdk");
  });

  it("fails gracefully when npm install exits non-zero", async () => {
    const mockSandbox = {
      exec: async (cmd: string) => {
        if (cmd.includes("test -f")) {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        if (cmd.includes("npm install")) {
          return { exitCode: 1, stdout: "", stderr: "EHOSTUNREACH" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      makeDir: async () => {},
      writeFile: async () => {},
    } as any;

    const ready = await ensureClaudeSdkRunner(mockSandbox);
    expect(ready).toBe(false);
  });

  it("does not publish the runner if the package installs but the SDK cannot load", async () => {
    const writes: string[] = [];
    const sandbox: Parameters<typeof ensureClaudeSdkRunner>[0] = {
      exec: async (command) => ({
        exitCode: command.startsWith("npm install") || command.startsWith("rm -rf") ? 0 : 1,
        stdout: "",
        stderr: "",
        durationMs: 0,
      }),
      makeDir: async () => {},
      writeFile: async (path) => { writes.push(path); },
    };

    expect(await ensureClaudeSdkRunner(sandbox)).toBe(false);
    expect(writes).not.toContain(CLAUDE_RUNNER_SCRIPT);
  });

  it("clears a partial SDK install before trying again", async () => {
    let cleaned = false;
    const sandbox: Parameters<typeof ensureClaudeSdkRunner>[0] = {
      exec: async (command) => {
        if (command.startsWith("rm -rf")) cleaned = true;
        const smoke = command.includes("SDK_OK");
        return {
          exitCode: command.startsWith("test ") || (smoke && !cleaned) ? 1 : 0,
          stdout: smoke && cleaned ? "SDK_OK\n" : "",
          stderr: "",
          durationMs: 0,
        };
      },
      makeDir: async () => {},
      writeFile: async () => {},
    };
    expect(await ensureClaudeSdkRunner(sandbox)).toBe(true);
    expect(cleaned).toBe(true);
  });

  it("reports only new usage after resume and does not repeat a failed turn", async () => {
    const tempRoot = resolve(tmpdir());
    const directory = await mkdtemp(join(tempRoot, "cw-claude-runner-"));
    try {
      const sdkPath = join(directory, "node_modules", "@anthropic-ai", "claude-agent-sdk");
      await mkdir(sdkPath, { recursive: true });
      await writeFile(join(sdkPath, "package.json"), JSON.stringify({ main: "./index.mjs" }));
      await writeFile(join(sdkPath, "index.mjs"), `
        const id = "203b32a3-3a20-440f-8591-1674d21d740b";
        export const getSessionInfo = async (sessionId) => sessionId === id ? { sessionId } : undefined;
        export function query({ prompt, options }) {
          const expected = process.env.CW_PERSONAL_SKILLS === "1" ? ["user"] : [];
          if (JSON.stringify(options.settingSources) !== JSON.stringify(expected) ||
              (expected.length && options.skills !== "all") ||
              !options.strictMcpConfig || !options.settings.disableAllHooks) throw new Error("Unexpected skill settings");
          if (options.mcpServers?.docs?.url !== "http://127.0.0.1:1234/test/docs") throw new Error("Missing MCP config");
          const stream = (async function* () {
            yield { type: "system", subtype: "init", session_id: id };
            yield { type: "assistant", message: { content: [
              { type: "tool_use", id: "call", name: "mcp__docs__read", input: { value: "private-input" } },
            ] } };
            yield { type: "user", message: { content: [
              { type: "tool_result", tool_use_id: "call", content: "private-result" },
            ] }, tool_use_result: "private-result" };
            if (prompt === "fail") {
              yield { type: "assistant", message: { content: [{ type: "text", text: "Started" }] } };
              throw new Error("Transport failed");
            }
            const turns = options.resume ? 2 : 1;
            yield {
              type: "result", subtype: "success", session_id: id,
              usage: { input_tokens: 8, output_tokens: 2 },
              modelUsage: { sonnet: { inputTokens: 8 * turns, outputTokens: 2 * turns } },
              total_cost_usd: 0.25 * turns,
            };
          })();
          return Object.assign(stream, { close() {} });
        }
      `);
      const runner = join(directory, "runner.mjs");
      const promptFile = join(directory, "prompt.txt");
      await cp(new URL("./agent/claude-runner.mjs", import.meta.url), runner);
      const run = async (prompt: string, isContinue: boolean) => {
        await writeFile(promptFile, prompt);
        const child = Bun.spawnSync(["node", runner], {
          cwd: directory,
          env: {
            ...process.env,
            CW_PROMPT_FILE: promptFile,
            CW_SESSION_FILE: join(directory, "session"),
            CW_CONTINUE: isContinue ? "1" : "0",
            CW_PERSONAL_SKILLS: prompt === "fail" ? "0" : "1",
            CW_MCP_CONFIG: JSON.stringify({ mcpServers: { docs: { type: "http", url: "http://127.0.0.1:1234/test/docs" } } }),
          },
        });
        expect(child.stdout.toString()).not.toContain("private-");
        return {
          exitCode: child.exitCode,
          lines: child.stdout.toString().split("\n").map(parseClaudeRunnerLine),
        };
      };

      expect((await run("first", false)).exitCode).toBe(0);
      const resumed = await run("second", true);
      expect(resumed.exitCode).toBe(0);
      expect(resumed.lines.find((line) => line?.t === "session")).toMatchObject({ resumed: true });
      expect(resumed.lines.find((line) => line?.t === "result")).toMatchObject({
        totalCostUsd: 0.25, modelUsage: { sonnet: { inputTokens: 8, outputTokens: 2 } },
      });

      const failed = await run("fail", true);
      expect(failed.exitCode).toBe(1);
      expect(failed.lines.filter((line) => line?.t === "session")).toHaveLength(1);
      expect(failed.lines.find((line) => line?.t === "result")).toMatchObject({ error: "Transport failed" });
    } finally {
      if (dirname(directory) === tempRoot) await rm(directory, { recursive: true, force: true });
    }
  });

  it("streams structured events from Claude SDK protocol lines", () => {
    const capturedEvents: StreamEvent[] = [];
    const taskId = "task-test-claude";

    const lines = [
      `CW1 {"t":"ready","sdk":"0.3.319","node":"v22.0.0"}`,
      `CW1 {"t":"session","id":"sess_abc","resumed":false}`,
      `CW1 {"t":"ev","e":{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Analyzing the file tree"}]}}}`,
      `CW1 {"t":"ev","e":{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool_1","name":"Bash","input":{"command":"npm run build"}}]}}}`,
      `CW1 {"t":"ev","e":{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool_1","content":"Build succeeded","is_error":false}]}}}`,
      `CW1 {"t":"ev","e":{"type":"assistant","message":{"content":[{"type":"text","text":"Build completed successfully."}]}}}`,
      `CW1 {"t":"result","code":0,"usage":{"input_tokens":5000,"output_tokens":600},"totalCostUsd":0.02}`,
    ];

    for (const line of lines) {
      const parsed = parseClaudeRunnerLine(line);
      expect(parsed).not.toBeNull();
      if (parsed?.t === "ev") {
        const events = mapClaudeSdkEvent(parsed.e, taskId);
        capturedEvents.push(...events);
      }
    }

    expect(capturedEvents.length).toBe(4);
    expect(capturedEvents[0]?.type).toBe("thought");
    expect(capturedEvents[1]?.type).toBe("tool_call");
    expect(capturedEvents[2]?.type).toBe("tool_result");
    expect(capturedEvents[3]?.type).toBe("agent_message");

    if (capturedEvents[1]?.type === "tool_call") {
      expect(capturedEvents[1].tool).toBe("bash");
      expect(capturedEvents[1].args.command).toBe("npm run build");
    }
    if (capturedEvents[2]?.type === "tool_result") {
      expect(capturedEvents[2].output).toBe("Build succeeded");
      expect(capturedEvents[2].exitCode).toBe(0);
    }
  });
});
