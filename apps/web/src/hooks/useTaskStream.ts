"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import type { StreamEvent, TaskStatus } from "@cloud-worker/shared";
import { StreamEventSchema } from "@cloud-worker/shared";
import { cancelTask as apiCancelTask, fetchTask } from "../lib/api";
import { createSandboxOutput } from "../lib/sandbox-output";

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
  const [terminalOutput, setTerminalOutput] = useState("");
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

  const clearTerminal = useCallback(() => {
    setTerminalOutput("");
  }, []);

  const cancel = useCallback(async () => {
    if (!taskId) return;
    await apiCancelTask(taskId);
    setStatus("cancelled");
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    const API_BASE = process.env.NEXT_PUBLIC_API_URL || "";
    const streamUrl = `${API_BASE}/api/tasks/${taskId}/stream`;
    const eventSource = new EventSource(streamUrl);
    const sandboxOutput = createSandboxOutput();
    const seenEvents = new Set<string>();
    // Reconnects replay the full log. Count raw chunks because identical
    // writes in the same millisecond are valid within a single connection.
    const rawCounts = new Map<string, number>();
    let replay = new Map<string, number>();

    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    let hasPullRequest = false;
    let hasReview = false;
    let checkingPullRequest = false;

    const updatePullRequest = (url?: string) => {
      if (!url || !active) return;
      hasPullRequest = true;
      setPullRequestUrl(url);
    };

    const recoverPullRequest = async () => {
      if (hasReview || hasPullRequest || checkingPullRequest) return;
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

    eventSource.onopen = () => {
      replay = new Map(rawCounts);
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

        const key = JSON.stringify(event);
        if (event.type === "stdout" || event.type === "stderr") {
          const remaining = replay.get(key) ?? 0;
          if (remaining > 0) {
            replay.set(key, remaining - 1);
            return;
          }
          rawCounts.set(key, (rawCounts.get(key) ?? 0) + 1);
        } else {
          if (seenEvents.has(key)) return;
          seenEvents.add(key);
          setEvents((prev) => [...prev, event]);
        }

        const chunk = sandboxOutput(event);
        if (chunk) setTerminalOutput(prev => prev + chunk);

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
          case "review": {
            hasReview = true;
            break;
          }
          case "diff": {
            setDiff(event.diff);
            break;
          }
          case "status": {
            setStatus(event.status);
            updatePullRequest(event.pullRequestUrl);
            if (event.status === "waiting_input" || event.status === "completed") {
              // Older workers saved the URL without including it in status events.
              void recoverPullRequest();
            }
            if (
              event.status === "completed" ||
              event.status === "failed" ||
              event.status === "cancelled"
            ) {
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
            setStatus("completed");
            updatePullRequest(event.pullRequestUrl);
            void recoverPullRequest();
            closeStream();
            break;
          }
          case "error": {
            setError(event.message);
            setStatus("failed");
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

  const isFinished =
    status === "completed" || status === "failed" || status === "cancelled";

  return {
    status,
    events,
    terminalBuffer,
    terminalOutput,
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
