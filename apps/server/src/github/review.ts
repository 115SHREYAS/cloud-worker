import type { PublishReview, Task } from "@cloud-worker/shared";
import { ReviewConflict, type TaskRecord, type TaskRepository } from "../db/repository.ts";
import type { TaskWorker } from "../queue/task-worker.ts";
import type { TaskQueue } from "../queue/task-queue.ts";
import { canWriteRepository, type GitHubTokenManager } from "./token-manager.ts";
import { createPullRequest } from "./pull-request.ts";

export class ReviewError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export async function repositoryClient(repo: TaskRepository, task: TaskRecord, manager?: GitHubTokenManager) {
  const { owner, repo: name, installationId } = task.repo;
  const user = task.userId && await repo.getUser(task.userId);
  if (!user || !installationId || !manager?.isConfigured()) {
    throw new ReviewError("Connect GitHub to access this branch.", 403);
  }
  const { data } = await manager.getAppOctokit().rest.apps.getRepoInstallation({ owner, repo: name });
  if (data.id !== installationId) throw new ReviewError("Repository installation changed.", 403);
  const client = await manager.getInstallationOctokit(installationId);
  if (!await canWriteRepository(client, owner, name, user)) {
    throw new ReviewError("Repository write access required.", 403);
  }
  return client;
}

function checkedReview(task: Task, input: { revision: string; head: string }) {
  const review = task.review;
  if (!review || review.revision !== input.revision || review.head !== input.head ||
    review.pushedHead !== input.head || review.delivery !== "pushed" ||
    (review.publishingUntil ?? 0) > Date.now()) throw new ReviewConflict();
  return review;
}

async function remoteReview(repo: TaskRepository, task: TaskRecord, manager?: GitHubTokenManager) {
  const client = await repositoryClient(repo, task, manager);
  const { owner, repo: name, branch: base } = task.repo;
  const target = { owner, repo: name };
  const branch = task.workingBranch;
  const [ref, pulls] = await Promise.all([
    client.rest.git.getRef({ ...target, ref: "heads/" + branch }),
    client.rest.pulls.list({ ...target, head: owner + ":" + branch, base, state: "all" }),
  ]);
  if (ref.data.object.sha !== task.review?.head) {
    throw new ReviewError("The GitHub branch changed since this review. Inspect it on GitHub before continuing.");
  }
  const matching = pulls.data.filter(pr => pr.head.repo?.full_name.toLowerCase() === (owner + "/" + name).toLowerCase());
  return { client, target, base, branch, existing: matching.find(pr => pr.state === "open") ?? matching[0] };
}

export async function resumeReview(
  repo: TaskRepository, task: TaskRecord, queue: TaskQueue, manager: GitHubTokenManager | undefined,
  input: { revision: string; head: string; prompt: string; updatePullRequest?: boolean },
) {
  checkedReview(task, input);
  if (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled") throw new ReviewConflict();
  const { existing } = await remoteReview(repo, task, manager);
  if (task.pullRequestUrl || existing) {
    if (!existing || existing.state !== "open" || existing.html_url !== task.pullRequestUrl || !input.updatePullRequest) {
      throw new ReviewError("The pull request changed. Check the branch and open PR on GitHub before editing.");
    }
  }
  const resumedAt = Date.now();
  // Only chats that already opted into a personal library carry a revision.
  const skillRevision = task.skillRevision && task.userId
    ? await repo.getSkillRevision(task.userId) ?? undefined : undefined;
  const pending = await repo.updateTask(task.id, {
    status: "pending", queuedPrompt: input.prompt, resumedAt, skillRevision,
    completedAt: undefined, sandboxId: undefined, warmExpiresAt: undefined, error: undefined,
  }, task);
  try {
    await queue.enqueue(task.id, resumedAt);
  } catch {
    await repo.updateTask(task.id, {
      status: task.status, queuedPrompt: task.queuedPrompt, resumedAt: task.resumedAt,
      completedAt: task.completedAt, error: task.error, skillRevision: task.skillRevision,
    }, pending);
    throw new ReviewError("Could not queue the edits. Try again.", 503);
  }
  return pending;
}

export async function publishReview(
  repo: TaskRepository, task: TaskRecord, manager: GitHubTokenManager | undefined,
  worker: TaskWorker | undefined, input: PublishReview,
) {
  const review = checkedReview(task, input);
  if (task.pullRequestUrl) return { pullRequestUrl: task.pullRequestUrl };
  if (!review.complete || !review.hasChanges || !review.mergeBase || !task.diff ||
    task.queuedPrompt || review.turn !== task.currentTurn) throw new ReviewConflict();
  if (task.status === "waiting_input" && input.finishSession) {
    if (!await worker?.finishForReview(task.id, input.revision)) throw new ReviewConflict();
    const finished = await repo.getTask(task.id);
    if (!finished) throw new ReviewConflict();
    task = finished;
    checkedReview(task, input);
  }
  if (task.status !== "completed") throw new ReviewConflict();

  // A conditional write serializes cold restarts and publication across server instances.
  // If a process dies, the next attempt reconciles the remote PR after the lease expires.
  const claimed = await repo.updateTask(task.id, {
    review: { ...review, publishingUntil: Date.now() + 120_000 },
  }, task);
  let pullRequestUrl: string | undefined;
  try {
    const { client, target, base, branch, existing } = await remoteReview(repo, task, manager);
    if (existing) {
      if (existing.state !== "open") throw new ReviewError("This branch already has a closed or merged PR. Check it on GitHub.");
      pullRequestUrl = existing.html_url;
      return { pullRequestUrl, changed: existing.head.sha !== input.head };
    }
    const comparison = await client.rest.repos.compareCommitsWithBasehead({
      ...target, basehead: base + "..." + input.head, per_page: 1,
    });
    if (comparison.data.merge_base_commit.sha !== review.mergeBase || !comparison.data.ahead_by) {
      throw new ReviewError("The comparison with the target branch changed. Request a fresh review before publishing.");
    }
    const result = await createPullRequest({
      ...target, installationId: task.repo.installationId, tokenManager: manager,
      branch, baseBranch: base, title: input.title, body: input.body, draft: input.draft,
    });
    pullRequestUrl = result.pullRequestUrl;
    return { pullRequestUrl, changed: result.head !== input.head };
  } finally {
    await repo.updateTask(task.id, { review, ...(pullRequestUrl ? { pullRequestUrl } : {}) }, claimed);
  }
}
