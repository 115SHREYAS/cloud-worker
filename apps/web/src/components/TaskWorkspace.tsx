"use client";

import { useState, useEffect } from "react";
import type { Task, TaskStatus } from "@cloud-worker/shared";
import { useTaskStream } from "../hooks/useTaskStream";
import { sendFollowUpPrompt, finishTaskSession } from "../lib/api";
import { TerminalView } from "./TerminalView";
import { DiffViewer } from "./DiffViewer";
import { AgentStreamView } from "./AgentStreamView";
import { AntigravitySignIn, AntigravityVerification } from "./AntigravitySignIn";
import {
  ArrowUp, Check, Clock3, ExternalLink, FileDiff, GitBranch,
  GitPullRequest, Loader2, MessageSquare, RefreshCw, Square, Terminal,
} from "lucide-react";

interface TaskWorkspaceProps {
  task: Task;
  onRefresh?: () => void;
  onPullRequestAvailable?: (taskId: string, url: string) => void;
}

type TaskTab = "stream" | "terminal" | "diff";

const taskTabs = [
  { id: "stream", label: "Chat", icon: MessageSquare },
  { id: "terminal", label: "Terminal", icon: Terminal },
  { id: "diff", label: "Changes", icon: FileDiff },
] satisfies { id: TaskTab; label: string; icon: typeof Terminal }[];

const taskStatuses = {
  pending: { label: "Queued", color: "bg-zinc-500" },
  provisioning: { label: "Starting sandbox", color: "bg-accent" },
  awaiting_auth: { label: "Waiting for Google sign-in", color: "bg-amber-300" },
  awaiting_verification: { label: "Waiting for Google verification", color: "bg-amber-300" },
  cloning: { label: "Preparing repo", color: "bg-accent" },
  running: { label: "Running", color: "bg-accent" },
  waiting_input: { label: "Ready for input", color: "bg-amber-300" },
  completed: { label: "Completed", color: "bg-emerald-300" },
  failed: { label: "Failed", color: "bg-rose-300" },
  cancelled: { label: "Cancelled", color: "bg-zinc-500" },
} satisfies Record<TaskStatus, { label: string; color: string }>;

function useWarmCountdown(expiresAt?: string, isWaiting?: boolean) {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);

  useEffect(() => {
    if (!isWaiting) return;

    const targetTime = expiresAt ? new Date(expiresAt).getTime() : Date.now() + 600_000;
    const tick = () => setSecondsLeft(Math.max(0, Math.floor((targetTime - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [expiresAt, isWaiting]);

  return isWaiting ? secondsLeft : null;
}

function FollowUpComposer({
  taskId,
  status,
  currentTurn,
  queuedPrompt,
  warmExpiresAt,
  onRefresh,
}: {
  taskId: string;
  status: TaskStatus;
  currentTurn: number;
  queuedPrompt: string | null;
  warmExpiresAt?: string;
  onRefresh?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [operation, setOperation] = useState<"submitting" | "finishing" | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const isWaiting = status === "waiting_input";
  const canSend = status === "running" || isWaiting;
  const countdown = useWarmCountdown(warmExpiresAt, isWaiting);
  const sendLabel = !canSend ? "Send when agent starts" :
    isWaiting ? "Send follow-up" : queuedPrompt ? "Queue another follow-up" : "Queue follow-up";

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || operation || !canSend) return;

    setOperation("submitting");
    setNotice(null);
    try {
      const result = await sendFollowUpPrompt(taskId, trimmed);
      // The existing endpoint can return a no-op when the sandbox expires while sending.
      if (!result.success || result.message === "Task session is not active.") {
        setNotice({ text: result.message, error: true });
      } else {
        setPrompt((draft) => draft.trim() === trimmed ? "" : draft);
        setNotice({ text: result.queued ? "Queued for the next turn." : "Follow-up sent.", error: false });
      }
      onRefresh?.();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "Couldn’t send follow-up.", error: true });
    } finally {
      setOperation(null);
    }
  };

  const handleFinish = async () => {
    if (operation) return;
    setOperation("finishing");
    setNotice(null);
    try {
      const result = await finishTaskSession(taskId);
      if (!result.finished) {
        setNotice({ text: "This session is no longer waiting for input.", error: true });
      }
      onRefresh?.();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "Couldn’t finish the session.", error: true });
    } finally {
      setOperation(null);
    }
  };

  const seconds = countdown ?? 600;
  const timeoutText = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <div className="w-full shrink-0 bg-background px-3 pt-2 pb-3 sm:px-6 sm:pb-5">
      <form onSubmit={handleSubmit} className="cw-composer mx-auto w-full max-w-[var(--workspace-content-width)]">
        {queuedPrompt && (
          <div className="flex min-w-0 items-center gap-2 border-b border-line px-3 py-2 text-xs text-zinc-400">
            <Clock3 size={14} className="shrink-0 text-accent" />
            <span className="shrink-0 text-zinc-200">Queued</span>
            <span className="min-w-0 truncate" title={queuedPrompt}>{queuedPrompt}</span>
          </div>
        )}

        {isWaiting && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-xs">
            <span className="flex items-center gap-2 text-zinc-300">
              <span className="size-1.5 rounded-full bg-amber-300" aria-hidden="true" />
              Ready for follow-up
              <span className="font-mono tabular-nums text-zinc-400" title="Sandbox idle time remaining">{timeoutText}</span>
            </span>
            <button type="button" onClick={handleFinish} disabled={operation !== null} className="cw-composer-trigger flex items-center gap-1.5 px-2 py-1 text-xs text-zinc-300">
              <Check size={14} />
              {operation === "finishing" ? "Finishing…" : "Finish session"}
            </button>
          </div>
        )}

        <div className="px-3 pt-3">
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            aria-label="Follow-up prompt"
            rows={2}
            placeholder={canSend ? "Write a follow-up…" : "Draft a follow-up…"}
            className="block w-full resize-y bg-transparent text-sm leading-relaxed text-zinc-100 placeholder-zinc-500 focus:outline-hidden max-h-[25dvh]"
          />
        </div>

        <div className="flex items-center gap-3 px-3 py-2.5">
          <div className="min-w-0 flex-1 text-xs text-zinc-400">
            {notice ? (
              <span role={notice.error ? "alert" : "status"} className={notice.error ? "text-rose-300" : "text-accent"}>{notice.text}</span>
            ) : !canSend ? "You can send when the agent starts." :
              isWaiting ? <span className="hidden sm:inline">Shift + Enter for a new line</span> : `Sends after turn ${currentTurn}`}
          </div>
          <button
            type="submit"
            disabled={!prompt.trim() || operation !== null || !canSend}
            className="cw-button cw-button-primary size-9 shrink-0 p-0"
            aria-label={sendLabel}
            title={sendLabel}
          >
            {operation === "submitting" ? <Loader2 size={16} className="motion-safe:animate-spin" /> : <ArrowUp size={17} />}
          </button>
        </div>
      </form>
    </div>
  );
}

export function TaskWorkspace({ task, onRefresh, onPullRequestAvailable }: TaskWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<TaskTab>("stream");
  const [isStopping, setIsStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const {
    status, events, terminalBuffer, terminalOutput, diff, pullRequestUrl,
    isFinished, isReconnecting, currentTurn, queuedPrompt, cancel, clearTerminal,
  } = useTaskStream(task.id, {
    initialStatus: task.status,
    initialTurn: task.currentTurn || 1,
    initialQueuedPrompt: task.queuedPrompt || null,
  });
  const effectivePullRequestUrl = pullRequestUrl || task.pullRequestUrl;
  const currentDiff = diff ?? task.diff ?? "";
  const taskStatus = taskStatuses[status];
  const verificationEvent = status === "awaiting_verification"
    ? events.findLast((event) => event.type === "status" && event.status === "awaiting_verification")
    : undefined;

  useEffect(() => {
    if (pullRequestUrl && pullRequestUrl !== task.pullRequestUrl) {
      onPullRequestAvailable?.(task.id, pullRequestUrl);
    }
  }, [onPullRequestAvailable, pullRequestUrl, task.id, task.pullRequestUrl]);

  const stopTask = async () => {
    if (isStopping) return;
    setIsStopping(true);
    setActionError(null);
    try {
      await cancel();
      onRefresh?.();
    } catch {
      setActionError("Couldn’t stop the task. Try again.");
    } finally {
      setIsStopping(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="shrink-0 border-b border-line bg-panel px-3 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-zinc-200">
              <span className={`size-1.5 rounded-full ${taskStatus.color}`} aria-hidden="true" />
              {taskStatus.label}
            </span>
            <span className="whitespace-nowrap">Turn {currentTurn}</span>
            {task.workingBranch && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 font-mono" title={task.workingBranch}>
                <GitBranch size={13} className="shrink-0" />
                <span className="truncate">{task.workingBranch}</span>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onRefresh && (
              <button type="button" onClick={onRefresh} aria-label="Refresh task" title="Refresh task" className="cw-icon-button">
                <RefreshCw size={14} />
              </button>
            )}
            {!isFinished && (
              <button type="button" onClick={stopTask} disabled={isStopping} className="cw-composer-trigger flex items-center gap-1.5 px-2 py-1.5 text-xs text-zinc-300">
                {isStopping ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Square size={12} />}
                {isStopping ? "Stopping…" : "Stop"}
              </button>
            )}
            {effectivePullRequestUrl && (
              <a href={effectivePullRequestUrl} target="_blank" rel="noreferrer" className="cw-composer-trigger flex items-center gap-1.5 px-2 py-1.5 text-xs text-accent">
                <GitPullRequest size={14} />
                Pull request
                <ExternalLink size={12} />
              </a>
            )}
          </div>
        </div>

        <div role="group" aria-label="Task views" className="flex gap-3 overflow-x-auto">
          {taskTabs.map(({ id, label, icon: Icon }) => (
            <button key={id} type="button" className="cw-tab" aria-pressed={activeTab === id} onClick={() => setActiveTab(id)}>
              <Icon size={14} />
              {label}
              {id === "diff" && currentDiff && <span className="size-1.5 rounded-full bg-accent" aria-label="Changes available" />}
            </button>
          ))}
        </div>
      </div>

      {actionError && <p role="alert" className="border-b border-line px-4 py-2 text-sm text-rose-300">{actionError}</p>}
      {isReconnecting && !isFinished && (
        <p role="status" className="border-b border-line px-4 py-2 text-xs text-zinc-400">Reconnecting to live output…</p>
      )}

      {status === "awaiting_auth" && <AntigravitySignIn taskId={task.id} />}
      {status === "awaiting_verification" && (
        <AntigravityVerification key={`${task.id}:${verificationEvent?.timestamp ?? "initial"}`} taskId={task.id} />
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <AgentStreamView
          task={task}
          status={status}
          currentTurn={currentTurn}
          events={events}
          terminalBuffer={terminalBuffer}
          diff={currentDiff}
          pullRequestUrl={effectivePullRequestUrl}
          onSwitchTab={setActiveTab}
          hidden={activeTab !== "stream"}
        />

        <div className={activeTab === "terminal" ? "flex min-h-0 flex-1 flex-col overflow-y-auto p-2 sm:p-5" : "hidden"}>
          <TerminalView buffer={terminalOutput} onClear={clearTerminal} />
        </div>

        {activeTab === "diff" && (
          <div className="flex-1 overflow-y-auto p-3 sm:p-5">
            <div className="mx-auto max-w-5xl"><DiffViewer diff={currentDiff} /></div>
          </div>
        )}
      </div>

      {!isFinished && (
        <FollowUpComposer
          taskId={task.id}
          status={status}
          currentTurn={currentTurn}
          queuedPrompt={queuedPrompt}
          warmExpiresAt={task.warmExpiresAt}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}
