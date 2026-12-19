import { resolveTaskProvider, type BranchReview, type StreamEvent, type TokenUsage } from "@cloud-worker/shared";
import type { SandboxManager } from "@cloud-worker/sandbox";
import type { TaskRecord, TaskRepository } from "../db/repository.ts";
import { formatPullRequestBody, generatePullRequestMetadata } from "../github/index.ts";

export function githubGitAuth(url: string, token: string): Record<string, string> {
  const credentials = Buffer.from("x-access-token:" + token).toString("base64");
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${credentials}`,
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
  };
}

export function resumeContext(history: StreamEvent[], original: string, instruction: string) {
  const recent = history.flatMap(event => {
    if (event.type === "turn_start" && event.turn > 1) return ["User: " + event.prompt.slice(0, 2000)];
    if (event.type === "agent_message") return ["Assistant: " + event.message.slice(-2000)];
    if (event.type === "done" && event.summary) return ["Summary: " + event.summary.slice(-2000)];
    return [];
  }).slice(-8);
  return [
    "You are continuing a previous chat in a new VM on the saved working branch.",
    "Use this history as context only. Work on the latest request below.",
    "Original request: " + original.slice(0, 4000), ...recent,
    "Latest request:", instruction,
  ].join("\n\n");
}

export async function saveBranchReview(
  sandbox: Pick<SandboxManager, "exec">,
  repo: TaskRepository,
  task: TaskRecord,
  turn: number,
  prompt: string,
  tokenUsage: TokenUsage | undefined,
  getToken: () => Promise<string>,
) {
  const baseBranch = task.repo.branch;
  const workingBranch = task.workingBranch;
  const git = (command: string) => sandbox.exec("git " + command, { cwd: "/workspace" });
  const previous = (await repo.getTask(task.id))?.review;
  const branch = await git("branch --show-current");
  let clean = branch.exitCode === 0 && branch.stdout.trim() === workingBranch;
  if (clean) clean = (await git("add -A")).exitCode === 0;
  if (clean) {
    const staged = await git("diff --cached --quiet");
    if (staged.exitCode === 1) {
      const meta = await generatePullRequestMetadata({ sandbox, prompt, baseBranch, workingBranch });
      const message = Buffer.from(meta.commitMessage).toString("base64");
      const commit = await sandbox.exec('echo "' + message + '" | base64 -d | git commit -F -', { cwd: "/workspace" });
      if (commit.exitCode !== 0) {
        const title = meta.title.replace(/["$\x60\\]/g, "") || "update from agent";
        clean = (await git('commit -m "' + title + '"')).exitCode === 0;
      }
    } else clean = staged.exitCode === 0;
  }
  const status = await git("status --porcelain");
  clean = clean && status.exitCode === 0 && !status.stdout.trim();
  const sha = async (command: string) => {
    const result = await git(command);
    return result.exitCode === 0 && /^[0-9a-f]{40}$/.test(result.stdout.trim()) ? result.stdout.trim() : undefined;
  };
  const head = await sha("rev-parse HEAD");
  const mergeBase = await sha('merge-base "' + baseBranch + '" HEAD');
  const patch = await git("diff --no-ext-diff --no-color " + (mergeBase ?? "HEAD") + (clean && head ? " " + head : "") + " --");
  const diff = patch.stdout.replaceAll("\0", "�");
  const complete = Boolean(clean && head && mergeBase && patch.exitCode === 0 && diff.length < 1_000_000);
  const meta = await generatePullRequestMetadata({ sandbox, prompt: task.prompt, baseBranch, workingBranch });
  const review: BranchReview = {
    revision: crypto.randomUUID(), turn, head, mergeBase, pushedHead: previous?.pushedHead,
    complete, hasChanges: Boolean(diff), title: meta.title.slice(0, 256),
    body: formatPullRequestBody({
      taskId: task.id, model: task.model, baseBranch, workingBranch,
      title: meta.title, diffStat: meta.diffStat, changedFiles: meta.changedFiles,
    }),
    delivery: "local",
  };
  if (!clean || !head) {
    review.delivery = "failed";
    review.problem = "Commit failed or the working branch changed. Ask the agent to fix it before finishing.";
  } else if (!task.repo.installationId) {
    review.problem = "Local changes only. Connect a GitHub repository to publish changes in a new task.";
  } else if ((mergeBase && head !== mergeBase) || previous?.pushedHead || diff) {
    review.delivery = "pending";
  }
  await repo.updateTask(task.id, { review, diff, tokenUsage });
  if (review.delivery !== "pending" || !head) return review;

  let result: BranchReview;
  try {
    const token = await getToken();
    const remote = "https://github.com/" + task.repo.owner + "/" + task.repo.repo + ".git";
    const ref = "refs/heads/" + workingBranch;
    const provider = resolveTaskProvider(task.model);
    const scopedAuth = provider === "antigravity" || provider === "grok-build";
    const push = await sandbox.exec(
      (scopedAuth ? 'git push --no-verify "' : 'git push "') + remote + '" "' + head + ':' + ref + '" && git ls-remote --exit-code "' + remote + '" "' + ref + '"',
      { cwd: "/workspace", timeoutMs: 60_000, env: scopedAuth ? githubGitAuth(remote, token) : {
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
      } },
    );
    if (push.exitCode !== 0 || push.stdout.trim() !== head + "\t" + ref) throw new Error("Push not confirmed");
    result = { ...review, delivery: "pushed", pushedHead: head };
  } catch {
    result = { ...review, delivery: "failed", problem: "GitHub push could not be confirmed. Retry in this session or save the diff before leaving." };
  }
  await repo.updateTask(task.id, { review: result });
  return result;
}
