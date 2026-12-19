import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { AgentSession, SandboxManager, type ExecOptions } from "@cloud-worker/sandbox";
import { AntigravityVerificationChallengeSchema, type BranchReview } from "@cloud-worker/shared";
import { MemoryTaskRepository } from "./db/repository.ts";
import { MemoryEventBus } from "./events/event-bus.ts";
import type { GitHubTokenManager } from "./github/token-manager.ts";
import { saveBranchReview } from "./queue/branch-review.ts";
import { DirectTaskQueue } from "./queue/task-queue.ts";
import { TaskWorker } from "./queue/task-worker.ts";
import { createSessionToken } from "./security/session.ts";
import { createServer } from "./server.ts";

const branch = "agent/patch-chat";
const base = "a".repeat(40);
const first = "b".repeat(40);
const second = "c".repeat(40);
const prUrl = "https://github.com/dev/repo/pull/12";
const user = { id: "dev", githubId: 7, username: "dev", email: "dev@example.org", avatarUrl: "" };
const patch = "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
const saved: BranchReview = {
  revision: crypto.randomUUID(), turn: 1, head: first, mergeBase: base, pushedHead: first,
  complete: true, hasChanges: true, delivery: "pushed", title: "Improve UI", body: "Description",
};
const action = { revision: saved.revision, head: first };
const publish = { ...action, title: "Reviewed", body: "Ready", draft: true, finishSession: false };

afterEach(() => mock.restore());

async function fixture(model = "codex") {
  const repo = new MemoryTaskRepository();
  await repo.upsertUser({ ...user, defaultModel: "codex", defaultAuthMode: "subscription", onboardingCompleted: true });
  await repo.createTask("chat", {
    repo: { owner: "dev", repo: "repo", branch: "main", installationId: 1 }, prompt: "Improve the UI", model,
  }, branch, user.id);
  const remote = { head: first, mergeBase: base, open: false, permission: "write", failPush: false };
  const pr = () => ({ number: 12, state: "open", html_url: prUrl, head: { sha: remote.head, repo: { full_name: "dev/repo" } } });
  const create = mock(async (_input: unknown) => {
    remote.open = true;
    return { data: pr() };
  });
  const manager = {
    isConfigured: () => true, getAppId: () => 1, getInstallationToken: async () => "test",
    getAppOctokit: () => ({ rest: { apps: { getRepoInstallation: async () => ({ data: { id: 1 } }) } } }),
    getInstallationOctokit: async () => ({ rest: {
      repos: {
        getCollaboratorPermissionLevel: async () => ({ data: { permission: remote.permission, user: { id: 7 } } }),
        compareCommitsWithBasehead: async () => ({ data: { merge_base_commit: { sha: remote.mergeBase }, ahead_by: 1 } }),
      },
      git: { getRef: async () => ({ data: { object: { sha: remote.head } } }) },
      pulls: { list: async () => ({ data: remote.open ? [pr()] : [] }), create },
    } }),
  } as unknown as GitHubTokenManager;
  const eventBus = new MemoryEventBus();
  const worker = new TaskWorker(repo, eventBus, manager);
  const queue = new DirectTaskQueue(worker);
  const server = createServer({ port: 0, repo, queue, worker, tokenManager: manager, eventBus });
  const request = (path: string, body?: unknown, sub = user.id) => fetch("http://localhost:" + server.port + "/api/tasks/chat/" + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + createSessionToken({ ...user, sub }), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const seed = (review = saved) => repo.updateTask("chat", { review, diff: patch, status: "completed", currentTurn: 1 });
  return { repo, remote, worker, create, request, seed, queue, close: () => { worker.cancel("chat"); server.stop(true); } };
}

it("keeps Grok Build on the same warm branch and stops a queued turn after disconnect", async () => {
  const f = await fixture("grok-build/composer-2.5");
  const apiKey = "private-grok-credential";
  const commands: string[] = [];
  const vm = {
    sandboxId: "grok-vm", privateEgressBlocked: true, prepareWorkspace: async () => {}, destroy: async () => {},
    sandbox: {
      files: { write: async () => {} },
      commands: { run: async () => ({ stdout: "FIREWALL_APPLIED", exitCode: 0 }) },
    },
    exec: async (cmd: string) => {
      commands.push(cmd);
      const stdout = cmd.includes("--abbrev-ref") || cmd === "git branch --show-current" ? branch
        : cmd === "git rev-parse HEAD" ? first : cmd.startsWith("git merge-base") ? base
        : cmd.startsWith("git diff --no-ext-diff") ? patch
        : cmd.startsWith("git push") ? first + "\trefs/heads/" + branch : "";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const provision = spyOn(SandboxManager, "create").mockResolvedValue(vm as unknown as SandboxManager);
  const turns: boolean[] = [];
  spyOn(AgentSession, "create").mockImplementation((sandbox, config) => {
    expect(sandbox).toBe(vm as unknown as SandboxManager);
    expect(config).toMatchObject({ provider: "grok-build", apiKey, model: "composer-2.5", mcpServers: [] });
    return {
      run: async (_prompt: string, options: { isContinue: boolean }) => {
        turns.push(options.isContinue);
        if (turns.length === 2) await f.repo.deleteAuthSession("grok-build", user.id);
        if (turns.length <= 2) expect(f.worker.queueFollowUp("chat", "Continue the edit").queued).toBe(true);
        return { exitCode: 0, stdout: "", stderr: "", sdkUsage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
      },
    } as unknown as AgentSession;
  });
  try {
    await f.repo.saveAuthSession("grok-build", JSON.stringify({ apiKey, apiKeyExpiresAtMs: Date.now() + 60000 }), user.id);
    await f.worker.processTask("chat");
    expect(turns).toEqual([false, true]);
    expect(provision).toHaveBeenCalledTimes(1);
    expect(provision.mock.calls[0]?.[0]?.allowPublicTraffic).toBe(false);
    expect(provision.mock.calls[0]?.[0]?.blockPrivateEgress).toBe(true);
    const task = await f.repo.getTask("chat");
    expect(task?.error).toContain("connection changed");
    expect(task?.tokenUsage).toEqual({ inputTokens: 10, outputTokens: 6, totalTokens: 16 });
    expect(task?.review).toMatchObject({ turn: 2, delivery: "pushed", head: first });
    expect(commands.join("\n")).not.toContain("x-access-token");
    expect(commands.join("\n")).not.toContain("checkout -B");
    expect(JSON.stringify(await f.repo.getLogs("chat"))).not.toContain(apiKey);
    expect(f.create).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("starts OpenCode fresh in a replacement sandbox and resumes on the next warm turn", async () => {
  const commands: string[] = [];
  const session = AgentSession.create({
    exec: async (command: string) => {
      if (command.startsWith("node ")) commands.push(command);
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    writeFile: async () => {},
    gitDiff: async () => "",
    sandbox: { files: { remove: async () => {} } },
  } as unknown as SandboxManager, { provider: "opencode", openCodeProxy: { baseUrl: "http://localhost", token: "test" } });
  await session.run("restored context", { isContinue: true, freshSandbox: true });
  await session.run("next edit", { isContinue: true });
  expect(commands[0]).toContain(" false ");
  expect(commands[1]).toContain(" true ");
});

it("retries an Antigravity turn after verification and saves its branch for review", async () => {
  const f = await fixture("antigravity");
  const files = new Map<string, string>();
  const turns: string[] = [];
  const login = Promise.withResolvers<void>();
  const signInUrl = "https://accounts.google.com/o/oauth2/auth?state=test&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
  const verificationUrl = "https://accounts.google.com/v3/signin/continue?plt=test";
  const root = "/home/user/.cloud-worker/antigravity";
  const waitUntil = async (condition: () => boolean | Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await condition()) return;
      const task = await f.repo.getTask("chat");
      if (task?.status === "failed") throw new Error(task.error);
      await Bun.sleep(10);
    }
    throw new Error("The mocked Antigravity task did not reach the expected state.");
  };
  const exec = mock(async (command: string, options?: ExecOptions) => {
    let stdout = "";
    let exitCode = 0;
    if (command.includes("FIREWALL_APPLIED")) stdout = "FIREWALL_APPLIED";
    if (command === "git branch --show-current" || command.includes("--abbrev-ref")) stdout = branch;
    if (command.startsWith("git rev-parse HEAD")) stdout = first;
    if (command.startsWith("git merge-base")) stdout = base;
    if (command.startsWith("git diff --no-ext-diff")) stdout = patch;
    if (command.startsWith("git push")) stdout = first + "\trefs/heads/" + branch;
    if (command.startsWith("node") && command.includes(root)) {
      turns.push(command);
      if (turns.length === 1) {
        files.set(root + "/verification.json", JSON.stringify(verificationUrl));
        exitCode = 3;
      } else {
        await options?.onStdout?.('{"type":"agent_message","message":"Updated the file"}\n');
      }
    }
    return { exitCode, stdout, stderr: "", durationMs: 1 };
  });
  spyOn(SandboxManager, "create").mockResolvedValue({
    sandboxId: "antigravity-test", prepareWorkspace: async () => {}, makeDir: async () => {},
    exec, gitDiff: async () => patch,
    destroy: async () => login.resolve(),
    readFile: async (path: string) => files.get(path) ?? "",
    writeFile: async (path: string, content: string) => files.set(path, content),
    sandbox: {
      files: { remove: async (path: string) => files.delete(path) },
      commands: {
        run: async (_command: string, options: ExecOptions) => {
          await options.onStdout?.(signInUrl + "\n");
          return { pid: 42, wait: () => login.promise, kill: async () => login.resolve() };
        },
        sendStdin: async (pid: number, input: string) => {
          expect(pid).toBe(42);
          expect(input).toBe("test-code\n");
          login.resolve();
        },
      },
    },
  } as unknown as SandboxManager);
  try {
    await f.queue.enqueue("chat");
    await waitUntil(() => files.has(root + "/login.json"));
    expect(await (await f.request("antigravity-auth")).json()).toMatchObject({ challenge: { authorizationUrl: signInUrl } });
    expect((await f.request("antigravity-auth", { code: "test-code" }, "other")).status).toBe(404);
    expect((await f.request("antigravity-auth", { code: "test-code" })).status).toBe(204);
    await waitUntil(async () => (await f.repo.getTask("chat"))?.status === "awaiting_verification");
    const challenge = AntigravityVerificationChallengeSchema.parse(await (await f.request("antigravity-verification")).json());
    expect(challenge.url).toBe(verificationUrl);
    expect((await f.request("antigravity-verification", { challengeId: crypto.randomUUID() })).status).toBe(409);
    expect((await f.request("antigravity-verification", { challengeId: challenge.challengeId })).status).toBe(204);
    await waitUntil(async () => (await f.repo.getTask("chat"))?.status === "waiting_input");
    expect(turns.map((command) => command.split(" ").at(-1))).toEqual(["false", "true"]);
    expect((await f.repo.getLogs("chat")).filter(({ type }) => type === "turn_start")).toHaveLength(1);
    expect((await f.repo.getTask("chat"))?.review).toMatchObject({ pushedHead: first, delivery: "pushed" });
    const clone = exec.mock.calls.find(([command]) => command.startsWith("git clone"));
    expect(clone?.[0]).toContain('"https://github.com/dev/repo.git"');
    expect(clone?.[1]?.env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/dev/repo.git.extraHeader");
    expect(f.create).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("refreshes personal skills when queuing a new sandbox", async () => {
  const f = await fixture();
  try {
    await f.seed();
    await f.repo.updateTask("chat", { skillRevision: "previous" });
    spyOn(f.repo, "getSkillRevision").mockResolvedValue("current");
    spyOn(f.queue, "enqueue").mockResolvedValue(undefined);
    expect((await f.request("resume", { ...action, prompt: "Change colors" })).status).toBe(202);
    expect((await f.repo.getTask("chat"))?.skillRevision).toBe("current");
  } finally { f.close(); }
});

it("reviews without a worker job and creates exactly one draft for the saved commit", async () => {
  const f = await fixture();
  const enqueue = spyOn(f.queue, "enqueue");
  try {
    await f.seed();
    expect((await f.request("changes", undefined, "other")).status).toBe(404);
    expect((await f.request("pull-request", publish, "other")).status).toBe(404);
    expect(await (await f.request("changes")).json()).toMatchObject({ diff: patch, review: saved });
    await Promise.all([f.request("pull-request", publish), f.request("pull-request", publish)]);
    expect(await (await f.request("pull-request", publish)).json()).toMatchObject({ pullRequestUrl: prUrl });
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledWith({ owner: "dev", repo: "repo", head: branch, base: "main", title: "Reviewed", body: "Ready", draft: true });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await f.request("resume", { ...action, prompt: "Change this" })).status).toBe(409);
  } finally { f.close(); }
});

it("blocks stale, incomplete, empty and unpushed reviews and rechecks repository access", async () => {
  const f = await fixture();
  try {
    for (const review of [{ ...saved, complete: false }, { ...saved, hasChanges: false }, { ...saved, delivery: "failed" as const }]) {
      await f.seed(review);
      expect((await f.request("pull-request", publish)).status).toBe(409);
    }
    await f.seed();
    f.remote.head = second;
    expect((await f.request("resume", { ...action, prompt: "Edit" })).status).toBe(409);
    expect((await f.request("pull-request", publish)).status).toBe(409);
    f.remote.head = first;
    f.remote.mergeBase = second;
    expect((await f.request("pull-request", publish)).status).toBe(409);
    f.remote.permission = "read";
    expect((await f.request("pull-request", publish)).status).toBe(403);
    expect(f.create).not.toHaveBeenCalled();
    expect((await f.repo.getTask("chat"))?.review?.publishingUntil).toBeUndefined();
  } finally { f.close(); }
});

it("clears the old patch on a full revert but still pushes the new commit", async () => {
  const f = await fixture();
  try {
    const task = await f.seed();
    const exec = mock(async (command: string) => {
      const stdout = command === "git branch --show-current" ? branch :
        command.startsWith("git merge-base") ? base :
        command === "git rev-parse HEAD" ? second :
        command.startsWith("git push") ? second + "\trefs/heads/" + branch : "";
      return { exitCode: 0, stdout, stderr: "", durationMs: 1 };
    });
    const result = await saveBranchReview({ exec }, f.repo, task, 2, "Revert",
      { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, async () => "test");
    expect(result).toMatchObject({ pushedHead: second, delivery: "pushed", hasChanges: false });
    expect((await f.repo.getTask("chat"))?.diff).toBe("");
    expect((await f.request("pull-request", publish)).status).toBe(409);
  } finally { f.close(); }
});

it("recovers an already opened PR and rolls back a failed queue submission", async () => {
  const f = await fixture();
  try {
    await f.seed();
    f.remote.open = true;
    expect(await (await f.request("pull-request", publish)).json()).toMatchObject({ pullRequestUrl: prUrl });
    expect(f.create).not.toHaveBeenCalled();
    spyOn(f.queue, "enqueue").mockRejectedValue(new Error("offline"));
    expect((await f.request("resume", { ...action, prompt: "Improve", updatePullRequest: true })).status).toBe(503);
    expect(await f.repo.getTask("chat")).toMatchObject({ status: "completed", review: saved });
  } finally { f.close(); }
});

it("pushes without a PR, resumes the same chat and branch in a new VM, then publishes from warm idle", async () => {
  const f = await fixture();
  let head = first;
  const commands: string[] = [];
  const sandbox = {
    sandboxId: "test", prepareWorkspace: async () => {}, destroy: async () => {},
    exec: async (cmd: string) => {
      commands.push(cmd);
      let stdout = "";
      if (cmd.includes("FIREWALL_APPLIED")) stdout = "FIREWALL_APPLIED";
      if (cmd === "git branch --show-current" || cmd.includes("--abbrev-ref")) stdout = branch;
      if (cmd === "git rev-parse HEAD") stdout = head;
      if (cmd.startsWith("git merge-base")) stdout = base;
      if (cmd.startsWith("git diff --no-ext-diff")) stdout = patch;
      if (cmd.startsWith("git push")) {
        if (f.remote.failPush) return { stdout, stderr: "denied", exitCode: 1 };
        f.remote.head = head;
        stdout = head + "\trefs/heads/" + branch + "\n";
      }
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const provision = spyOn(SandboxManager, "create").mockResolvedValue(sandbox as unknown as SandboxManager);
  const prompts: string[] = [];
  spyOn(AgentSession, "create").mockImplementation(() => ({
    run: async (prompt: string, options: { freshSandbox: boolean }) => {
      if (prompts.length === 1) expect(options.freshSandbox).toBe(true);
      prompts.push(prompt);
      if (prompts.length > 1) head = second;
      return { exitCode: 0, stdout: "", stderr: "", sdkUsage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } };
    },
  } as unknown as AgentSession));
  const waitFor = async (status: string) => {
    for (let i = 0; i < 100; i++) {
      const task = await f.repo.getTask("chat");
      if (task?.status === status) return task;
      if (task?.status === "failed") throw new Error(task.error);
      await Bun.sleep(5);
    }
    throw new Error("Did not reach " + status);
  };
  try {
    await f.repo.saveAuthSession("codex", "test", user.id, "api_key");
    await f.queue.enqueue("chat");
    const one = await waitFor("waiting_input");
    expect(one.review).toMatchObject({ head: first, delivery: "pushed" });
    expect(f.worker.finishSession("chat")).toBe(true);
    await waitFor("completed");
    // The old run may flush this event after the new run was requested.
    await f.repo.saveLog("chat", { type: "done", taskId: "chat", timestamp: Date.now() + 60_000 });
    expect(f.create).not.toHaveBeenCalled();
    const resume = { head: first, revision: one.review!.revision, prompt: "Change colors" };
    const requests = await Promise.all([f.request("resume", resume), f.request("resume", resume)]);
    expect(requests.map(result => result.status).sort()).toEqual([202, 409]);
    const two = await waitFor("waiting_input");
    expect(two).toMatchObject({ currentTurn: 2, workingBranch: branch, review: { head: second }, tokenUsage: { totalTokens: 16 } });
    const stream = await f.request("stream");
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let replay = "";
    try {
      while (!replay.includes('"status":"waiting_input"')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        replay += decoder.decode(chunk.value);
      }
    } finally { await reader.cancel(); }
    expect(replay).toContain('"turn":2');
    expect(replay).not.toContain('"type":"done"');
    expect(replay).not.toContain('"status":"completed"');
    expect(prompts[1]).toContain("Improve the UI");
    expect(prompts[1]).toContain("Change colors");
    expect(commands.some(cmd => cmd.includes('--single-branch --branch "' + branch + '"'))).toBe(true);
    expect(commands.some(cmd => cmd.includes("checkout -B"))).toBe(false);
    expect(f.create).not.toHaveBeenCalled();
    expect(await f.worker.finishForReview("chat", one.review!.revision)).toBe(false);
    expect((await f.request("pull-request", { ...publish, revision: one.review!.revision, finishSession: true })).status).toBe(409);
    expect((await f.repo.getTask("chat"))?.status).toBe("waiting_input");
    const result = await f.request("pull-request", { ...publish, head: second, revision: two.review!.revision, finishSession: true });
    expect(await result.json()).toMatchObject({ pullRequestUrl: prUrl });
    expect(provision).toHaveBeenCalledTimes(2);
    expect(f.create).toHaveBeenCalledTimes(1);
    f.remote.failPush = true;
    expect((await f.request("resume", { head: second, revision: two.review!.revision, prompt: "Try again", updatePullRequest: true })).status).toBe(202);
    const three = await waitFor("waiting_input");
    expect(three.review?.delivery).toBe("failed");
    expect(three.pullRequestUrl).toBe(prUrl);
    expect(f.create).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});
