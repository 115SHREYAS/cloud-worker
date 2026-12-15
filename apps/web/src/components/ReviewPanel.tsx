"use client";

import { useEffect, useState } from "react";
import { GitBranch, GitPullRequest, Loader2 } from "lucide-react";
import type { BranchReview, Task, TaskStatus } from "@cloud-worker/shared";
import { fetchChanges, publishChanges } from "../lib/api";
import { DiffViewer } from "./DiffViewer";

interface Props {
  task: Task;
  review?: BranchReview;
  status: TaskStatus;
  currentTurn: number;
  queued: boolean;
  legacyDiff: string;
  onMention?: (location: string) => void;
  published: boolean;
  onPublished: (url: string, changed?: boolean) => void;
}

export function ReviewPanel({ task, review, status, currentTurn, queued, legacyDiff, onMention, published, onPublished }: Props) {
  const [patch, setPatch] = useState<string>();
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [title, setTitle] = useState(review?.title ?? "");
  const [body, setBody] = useState(review?.body ?? "");
  const [draft, setDraft] = useState(false);
  const revision = review?.revision;

  useEffect(() => {
    if (!revision || patch !== undefined) return;
    let active = true;
    fetchChanges(task.id).then(result => {
      if (!active) return;
      if (result.review?.revision !== revision) setError("The review changed. Refresh this chat.");
      else {
        setError("");
        setPatch(result.diff);
      }
    }).catch(() => {
      if (active) setError("Could not load changes. Reopen this tab to retry.");
    });
    return () => { active = false; };
  }, [task.id, revision, patch]);

  if (!review) return <div className="mx-auto max-w-[90rem]"><DiffViewer diff={legacyDiff} onMention={onMention} /></div>;

  const warm = status === "waiting_input";
  const ready = (warm || status === "completed") && !queued && currentTurn === review.turn;
  const canPublish = ready && !published && review.delivery === "pushed" &&
    review.complete && review.hasChanges && !!patch && !!review.head;
  const branchUrl = "https://github.com/" + task.repo.owner + "/" + task.repo.repo + "/tree/" + task.workingBranch;
  const inputStyle = "w-full rounded-md border border-line bg-background px-3 py-2 text-sm text-zinc-100";

  async function publish(event: React.FormEvent) {
    event.preventDefault();
    if (!canPublish || submitting || !review?.head) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await publishChanges(task.id, {
        revision: review.revision, head: review.head, title, body, draft, finishSession: warm,
      });
      setEditing(false);
      onPublished(result.pullRequestUrl, result.changed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the PR. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-[90rem] space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-zinc-300">
            <GitBranch size={14} />
            {review.delivery === "pushed"
              ? <a className="text-accent hover:underline" href={branchUrl} target="_blank" rel="noreferrer">Branch pushed ↗</a>
              : <span>{review.delivery === "pending" ? "Pushing branch…" : "Saved locally"}</span>}
            <span>→</span><code>{task.repo.branch}</code>
          </div>
          <p className="text-zinc-400">
            Turn {review.turn} · <code>{review.head?.slice(0, 7) ?? "Uncommitted"}</code>
            {review.complete && !review.hasChanges && " · No changes to publish"}
            {currentTurn > review.turn && " · Showing the last saved turn"}
          </p>
        </div>
        {canPublish && !editing && (
          <button className="cw-button cw-button-primary" onClick={() => setEditing(true)}>
            <GitPullRequest size={15} /> Create PR
          </button>
        )}
      </div>

      {review.problem && <p role="alert" className="text-sm text-amber-200">{review.problem}</p>}
      {!review.complete && <p className="text-sm text-amber-200">Incomplete diff. Check the branch before publishing on GitHub.</p>}
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      {editing && canPublish && (
        <form onSubmit={publish} className="space-y-3 rounded-lg border border-line bg-panel p-4 text-sm">
          <label className="block space-y-1.5">
            <span>Pull request title</span>
            <input className={inputStyle} required maxLength={256} value={title} onChange={event => setTitle(event.target.value)} />
          </label>
          <label className="block space-y-1.5">
            <span>Description</span>
            <textarea className={inputStyle} rows={6} maxLength={60000} value={body} onChange={event => setBody(event.target.value)} />
          </label>
          <label className="flex items-center gap-2 text-zinc-300">
            <input type="checkbox" checked={draft} onChange={event => setDraft(event.target.checked)} />
            Open as draft
          </label>
          {warm && <p className="text-xs text-zinc-400">This ends the warm session. Later edits will start a new sandbox.</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="cw-button cw-button-secondary" disabled={submitting} onClick={() => setEditing(false)}>Cancel</button>
            <button className="cw-button cw-button-primary" disabled={submitting || !title.trim()}>
              {submitting && <Loader2 className="animate-spin" size={14} />}
              {warm ? "Finish session and create PR" : "Create PR"}
            </button>
          </div>
        </form>
      )}
      {patch !== undefined ? <DiffViewer diff={patch} onMention={onMention} /> :
        !error && <p role="status" className="text-sm text-zinc-400">Loading changes…</p>}
    </div>
  );
}
