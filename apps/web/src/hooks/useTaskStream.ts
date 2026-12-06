"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import type { StreamEvent, TaskStatus } from "@cloud-worker/shared";
import { StreamEventSchema } from "@cloud-worker/shared";
import { cancelTask as apiCancelTask, fetchTask } from "../lib/api";

export interface ToolCallItem {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  output?: string;
  exitCode?: number;
  isError?: boolean;
  timestamp: number;
}

export interface TaskStreamState {
  status: TaskStatus;
  events: StreamEvent[];
  terminalBuffer: string;
  terminalOutput: string;
  thoughts: Array<{ thought: string; timestamp: number }>;
  toolCalls: ToolCallItem[];
  diff: string | undefined;
  pullRequestUrl: string | null;
  error: string | null;
  isConnected: boolean;
  isReconnecting: boolean;
  isFinished: boolean;
  currentTurn: number;
  queuedPrompt: string | null;
  cancel: () => Promise<void>;
  clearTerminal: () => void;
}

function isFinishedStatus(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function useTaskStream(
  taskId: string | null,
  options?: {
    initialStatus?: TaskStatus;
    initialTurn?: number;
    initialQueuedPrompt?: string | null;
    onChunk?: (data: string) => void;
  },
): TaskStreamState {
  const [status, setStatus] = useState<TaskStatus>(options?.initialStatus || "pending");
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [terminalBuffer, setTerminalBuffer] = useState<string>("");
  const [terminalOffset, setTerminalOffset] = useState(0);
  const [thoughts, setThoughts] = useState<Array<{ thought: string; timestamp: number }>>([]);
  const [toolCalls, setToolCalls] = useState<ToolCallItem[]>([]);
  const [diff, setDiff] = useState<string>();
  const [pullRequestUrl, setPullRequestUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [currentTurn, setCurrentTurn] = useState<number>(options?.initialTurn || 1);
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(options?.initialQueuedPrompt || null);

  const onChunkRef = useRef(options?.onChunk);
  useEffect(() => {
    onChunkRef.current = options?.onChunk;
  }, [options?.onChunk]);

  // Guards against duplicate structured events: the SSE route replays saved
  // logs on every (re)connect, so an EventSource auto-reconnect mid-task
  // re-delivers the full history. Replayed events are JSON-identical to the
  // originals, so exact-JSON equality identifies them.
  const seenEventKeysRef = useRef<Set<string>>(new Set());

  const clearTerminal = useCallback(() => {
    setTerminalOffset(terminalBuffer.length);
  }, [terminalBuffer.length]);

  const cancel = useCallback(async () => {
    if (!taskId) return;
    await apiCancelTask(taskId);
    setStatus("cancelled");
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    seenEventKeysRef.current = new Set();

    const API_BASE = process.env.NEXT_PUBLIC_API_URL || "";
    const streamUrl = `${API_BASE}/api/tasks/${taskId}/stream`;
    const eventSource = new EventSource(streamUrl);

    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    let hasPullRequest = false;
    let checkingPullRequest = false;

    const updatePullRequest = (url?: string) => {
      if (!url || !active) return;
      hasPullRequest = true;
      setPullRequestUrl(url);
    };

    const recoverPullRequest = async () => {
      if (hasPullRequest || checkingPullRequest) return;
      checkingPullRequest = true;
      try {
        const task = await fetchTask(taskId);
        if (!hasPullRequest) updatePullRequest(task.pullRequestUrl);
      } catch {
        // The live stream can still deliver the link at session completion.
      } finally {
        checkingPullRequest = false;
      }
    };

    const closeStream = () => {
      clearTimeout(closeTimer);
      eventSource.close();
      setIsConnected(false);
      setIsReconnecting(false);
    };

    const applyStreamStatus = (next: TaskStatus) => {
      // Replayed activity can arrive after cancellation or another terminal status.
      setStatus((current) => isFinishedStatus(current) ? current : next);
    };

    eventSource.onopen = () => {
      setIsReconnecting(false);
      setIsConnected(true);
      setError(null);
    };

    eventSource.onmessage = (messageEvent) => {
      try {
        const raw = JSON.parse(messageEvent.data);
        const parsed = StreamEventSchema.safeParse(raw);
        if (!parsed.success) return;

        const event = parsed.data;

        // Skip keepalive pings
        if (event.type === "ping") return;

        // Only store structured events in the events array to prevent unbounded memory growth
        if (event.type !== "stdout" && event.type !== "stderr") {
          const dedupeKey = JSON.stringify(event);
          if (seenEventKeysRef.current.has(dedupeKey)) return;
          seenEventKeysRef.current.add(dedupeKey);
          setEvents((prev) => [...prev, event]);
        }

        switch (event.type) {
          case "stdout":
          case "stderr": {
            setTerminalBuffer((prev) => prev + event.data);
            if (onChunkRef.current) {
              onChunkRef.current(event.data);
            }
            break;
          }
          case "thought": {
            setThoughts((prev) => [
              ...prev,
              { thought: event.thought, timestamp: event.timestamp },
            ]);
            break;
          }
          case "tool_call": {
            setToolCalls((prev) => [
              ...prev,
              {
                callId: event.callId,
                tool: event.tool,
                args: event.args,
                timestamp: event.timestamp,
              },
            ]);
            break;
          }
          case "tool_result": {
            setToolCalls((prev) =>
              prev.map((item) =>
                item.callId === event.callId
                  ? {
                      ...item,
                      output: event.output,
                      exitCode: event.exitCode,
                      isError: event.isError,
                    }
                  : item,
              ),
            );
            break;
          }
          case "diff": {
            setDiff(event.diff);
            break;
          }
          case "status": {
            applyStreamStatus(event.status);
            updatePullRequest(event.pullRequestUrl);
            if (event.status === "waiting_input" || event.status === "completed") {
              // Older workers saved the URL without including it in status events.
              void recoverPullRequest();
            }
            if (isFinishedStatus(event.status)) {
              // Legacy logs may end at status, while current runs publish
              // a trailing done or error event with the actual result.
              clearTimeout(closeTimer);
              closeTimer = setTimeout(closeStream, 5000);
            }
            break;
          }
          case "turn_start": {
            setCurrentTurn(event.turn);
            setQueuedPrompt(null);
            break;
          }
          case "prompt_queued": {
            setQueuedPrompt(event.prompt);
            break;
          }
          case "done": {
            applyStreamStatus("completed");
            updatePullRequest(event.pullRequestUrl);
            void recoverPullRequest();
            closeStream();
            break;
          }
          case "error": {
            setError(event.message);
            applyStreamStatus("failed");
            closeStream();
            break;
          }
        }
      } catch (err) {
        console.error("Error parsing SSE stream message:", err);
      }
    };

    eventSource.onerror = () => {
      setIsConnected(false);
      setIsReconnecting(true);
    };

    return () => {
      active = false;
      clearTimeout(closeTimer);
      eventSource.close();
    };
  }, [taskId]);

  const isFinished = isFinishedStatus(status);

  return {
    status,
    events,
    terminalBuffer,
    terminalOutput: terminalBuffer.slice(terminalOffset),
    thoughts,
    toolCalls,
    diff,
    pullRequestUrl,
    error,
    isConnected,
    isReconnecting,
    isFinished,
    currentTurn,
    queuedPrompt,
    cancel,
    clearTerminal,
  };
}
