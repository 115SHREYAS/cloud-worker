"use client";

import { useState, useEffect, useRef, useMemo, useId } from "react";
import type { Task, TaskStatus, StreamEvent } from "@cloud-worker/shared";
import { AVAILABLE_MODELS } from "@cloud-worker/shared";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Activity,
  AlertCircle,
  ArrowDown,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  GitPullRequest,
  Search,
  Terminal,
} from "lucide-react";
import { ProviderIcon } from "./ProviderIcon";

export interface AgentStreamViewProps {
  task: Task;
  status: TaskStatus;
  currentTurn: number;
  events: StreamEvent[];
  terminalBuffer: string;
  diff?: string;
  hidden?: boolean;
  pullRequestUrl?: string | null;
  onSwitchTab?: (tab: "terminal" | "diff") => void;
}

export type StreamItemType =
  | "thought"
  | "command"
  | "file_edit"
  | "file_read"
  | "search"
  | "message"
  | "status_step"
  | "diff_update"
  | "completed"
  | "error";

export interface StreamItem {
  id: string;
  type: StreamItemType;
  title?: string;
  content?: string;
  command?: string;
  filePath?: string;
  query?: string;
  output?: string;
  exitCode?: number;
  isError?: boolean;
  status?: "running" | "completed" | "failed";
  changeKind?: "add" | "update" | "delete";
  timestamp: number;
  turn: number;
}

export interface TurnGroup {
  turn: number;
  prompt: string;
  items: StreamItem[];
}

function stripAnsi(text: string): string {
  return text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
}

function cleanCommandOutput(output: string): string {
  if (!output) return "";
  const lines = output.split("\n");
  const filtered = lines.filter((line) => {
    const t = line.trim();
    if (t.startsWith("find: ‘../") || t.startsWith("find: '../")) return false;
    if (
      t.includes("Permission denied") &&
      (t.includes("/run/") || t.includes("/proc/") || t.includes("/sys/"))
    ) {
      return false;
    }
    return true;
  });
  return filtered.join("\n").trim();
}

/**
 * Parses events and raw terminal buffer into desktop-like stream items:
 * thoughts, commands, and assistant output texts.
 */
function useProcessedStreamItems({
  events,
  terminalBuffer,
  task,
  currentTurn,
}: {
  events: StreamEvent[];
  terminalBuffer: string;
  task: Task;
  currentTurn: number;
}): TurnGroup[] {
  return useMemo(() => {
    const turnGroups: Map<number, TurnGroup> = new Map();

    const getOrCreateTurn = (turnNum: number, promptText?: string): TurnGroup => {
      const existing = turnGroups.get(turnNum);
      if (existing) {
        if (promptText && !existing.prompt) {
          existing.prompt = promptText;
        }
        return existing;
      }
      const initialPrompt =
        turnNum === 1 ? task.prompt : promptText || `Turn ${turnNum} follow-up`;
      const group: TurnGroup = {
        turn: turnNum,
        prompt: initialPrompt,
        items: [],
      };
      turnGroups.set(turnNum, group);
      return group;
    };

    // Ensure Turn 1 exists
    getOrCreateTurn(1, task.prompt);

    // 1. Process first-class StreamEvents
    let activeTurn = 1;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (!event) continue;

      if (event.type === "turn_start") {
        activeTurn = event.turn;
        getOrCreateTurn(event.turn, event.prompt);
        continue;
      }

      const turnGroup = getOrCreateTurn(activeTurn);

      if (event.type === "thought") {
        turnGroup.items.push({
          id: `evt-thought-${i}`,
          type: "thought",
          content: event.thought,
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      } else if (event.type === "agent_message") {
        turnGroup.items.push({
          id: `evt-msg-${i}`,
          type: "message",
          content: event.message,
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      } else if (event.type === "tool_call") {
        const isBash = event.tool === "bash";
        const isEdit = event.tool === "write_file";
        const isRead = event.tool === "read_file";
        const isSearch = event.tool === "list_dir";

        const cmd =
          (event.args.command as string) ||
          (event.args.cmd as string) ||
          (event.args.description as string) ||
          JSON.stringify(event.args);
        const path =
          (event.args.targetFile as string) ||
          (event.args.path as string) ||
          (event.args.filePath as string) ||
          (event.args.description as string) ||
          "";
        const q = (event.args.query as string) || (event.args.regex as string) || "";
        const rawChange = event.args.change as string | undefined;
        const changeKind =
          rawChange === "add" || rawChange === "update" || rawChange === "delete"
            ? rawChange
            : undefined;

        turnGroup.items.push({
          id: event.callId || `evt-tool-${i}`,
          type: isBash
            ? "command"
            : isEdit
            ? "file_edit"
            : isRead
            ? "file_read"
            : isSearch
            ? "search"
            : "command",
          command: cmd,
          filePath: path,
          query: q,
          changeKind,
          status: "running",
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      } else if (event.type === "tool_result") {
        const target = turnGroup.items.find((it) => it.id === event.callId);
        if (target) {
          target.output = cleanCommandOutput(event.output || "");
          target.exitCode = event.exitCode;
          target.isError = event.isError;
          target.status =
            event.isError || (event.exitCode !== undefined && event.exitCode !== 0)
              ? "failed"
              : "completed";
        }
      } else if (event.type === "diff") {
        turnGroup.items.push({
          id: `evt-diff-${i}`,
          type: "diff_update",
          content: event.diff,
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      } else if (event.type === "status") {
        if (event.message && !event.message.includes("entering")) {
          turnGroup.items.push({
            id: `evt-status-${i}`,
            type: "status_step",
            title: event.message,
            timestamp: event.timestamp,
            turn: activeTurn,
          });
        }
      } else if (event.type === "done") {
        turnGroup.items.push({
          id: `evt-done-${i}`,
          type: "completed",
          content: event.summary,
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      } else if (event.type === "error") {
        turnGroup.items.push({
          id: `evt-err-${i}`,
          type: "error",
          content: event.message,
          timestamp: event.timestamp,
          turn: activeTurn,
        });
      }
    }

    // 2. If no first-class thought/tool events exist, extract high-level structure from terminalBuffer
    const hasStructuredEvents = Array.from(turnGroups.values()).some((g) =>
      g.items.some(
        (it) => it.type === "thought" || it.type === "message" || it.type === "command" ||
        it.type === "file_edit" || it.type === "file_read" || it.type === "search",
      ),
    );

    if (!hasStructuredEvents && terminalBuffer) {
      const cleanText = stripAnsi(terminalBuffer);
      const lines = cleanText.split("\n");
      const turnGroup = getOrCreateTurn(currentTurn || 1);
      const baseTimestamp =
        events.length > 0
          ? events[events.length - 1]?.timestamp || 0
          : task.createdAt
          ? new Date(task.createdAt).getTime()
          : 0;

      let currentThought: string[] = [];
      let currentNarrative: string[] = [];
      let currentCmd: {
        cmd: string;
        outputLines: string[];
        status: "completed" | "failed";
        exitCode: number;
      } | null = null;

      const flushThought = () => {
        if (currentThought.length > 0) {
          const text = currentThought.join("\n").trim();
          if (text) {
            turnGroup.items.push({
              id: `buf-thought-${turnGroup.items.length}`,
              type: "thought",
              content: text,
              timestamp: baseTimestamp,
              turn: currentTurn || 1,
            });
          }
          currentThought = [];
        }
      };

      const flushNarrative = (isFinal = false) => {
        if (currentNarrative.length > 0) {
          let text = currentNarrative.join("\n").trim();
          currentNarrative = [];

          // Clean commit title & prompt artifacts
          text = text
            .replace(/Wrote the commit title to `?\/tmp\/\.pr_title`?:?\s*`?[^`\n]+`?/g, "")
            .trim();
          text = text.replace(/^Commit title:\s*.+$/gm, "").trim();
          text = text.replace(/^\?\?\s+.*$/gm, "").trim();

          if (!text) return;

          // Filter out prompt echoes or startup noise
          if (
            text === task.prompt ||
            text.startsWith("Reading additional input") ||
            text.startsWith("OpenAI Codex v") ||
            text.startsWith("Workflow note:") ||
            text.startsWith("tokens used")
          ) {
            return;
          }

          // Deduplicate identical or substring messages
          const last = turnGroup.items[turnGroup.items.length - 1];
          if (
            last &&
            (last.content === text || (last.content && last.content.includes(text)))
          ) {
            return;
          }

          // Classify intermediate planning as thoughts and final reporting as message
          const isReasoning =
            !isFinal &&
            (text.match(
              /^(I’ll|I'll|I will|I am|I’m|I found|The repository appears|This checkout contains|Thinking)/i,
            ) ||
              text.length < 300);

          if (isReasoning && !isFinal) {
            turnGroup.items.push({
              id: `buf-thought-${turnGroup.items.length}`,
              type: "thought",
              content: text,
              timestamp: baseTimestamp,
              turn: currentTurn || 1,
            });
          } else {
            turnGroup.items.push({
              id: `buf-msg-${turnGroup.items.length}`,
              type: "message",
              content: text,
              timestamp: baseTimestamp,
              turn: currentTurn || 1,
            });
          }
        }
      };

      const flushCmd = () => {
        if (currentCmd) {
          const cleaned = cleanCommandOutput(currentCmd.outputLines.join("\n"));
          if (currentCmd.cmd.includes("/tmp/.pr_title")) {
            currentCmd = null;
            return;
          }
          turnGroup.items.push({
            id: `buf-cmd-${turnGroup.items.length}`,
            type: "command",
            command: currentCmd.cmd,
            output: cleaned || undefined,
            status: currentCmd.status,
            exitCode: currentCmd.exitCode,
            timestamp: baseTimestamp,
            turn: currentTurn || 1,
          });
          currentCmd = null;
        }
      };

      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i] ?? "";
        const line = rawLine.trim();

        // Skip harness banners & startup boilerplate
        if (
          line.startsWith("Reading additional input") ||
          line.startsWith("OpenAI Codex v") ||
          line.startsWith("workdir:") ||
          line.startsWith("model:") ||
          line.startsWith("provider:") ||
          line.startsWith("approval:") ||
          line.startsWith("sandbox:") ||
          line.startsWith("reasoning effort:") ||
          line.startsWith("reasoning summaries:") ||
          line.startsWith("session id:") ||
          line === "--------" ||
          line.includes("Cloud Worker MicroVM Session") ||
          line.includes("┌──") ||
          line.includes("└──")
        ) {
          continue;
        }

        if (line === "user" || line.startsWith("Workflow note:") || line === "---") {
          continue;
        }

        if (
          line === "tokens used" ||
          (line.match(/^\d{1,3}(,\d{3})*$/) && lines[i - 1]?.trim() === "tokens used")
        ) {
          continue;
        }

        // 1. Codex CLI "exec" marker
        if (line === "exec") {
          flushThought();
          flushNarrative(false);
          flushCmd();
          i++;
          const cmdLine = lines[i]?.trim() || "";
          let cmdClean = cmdLine;
          const matchIn = cmdLine.match(/^(.*?)\s+in\s+\/workspace$/);
          if (matchIn && matchIn[1]) cmdClean = matchIn[1];
          const matchBash = cmdClean.match(/^\/bin\/bash -lc ["'](.*)["']$/);
          if (matchBash && matchBash[1]) cmdClean = matchBash[1];

          currentCmd = {
            cmd: cmdClean,
            outputLines: [],
            status: "completed",
            exitCode: 0,
          };
          continue;
        }

        // Exit status for Codex command
        if (currentCmd && line.match(/^(exited \d+|succeeded) in \d+ms:/)) {
          const exitMatch = line.match(/^exited (\d+)/);
          if (exitMatch && exitMatch[1]) {
            currentCmd.exitCode = parseInt(exitMatch[1], 10);
            if (currentCmd.exitCode !== 0) currentCmd.status = "failed";
          }
          continue;
        }

        // 2. Codex CLI "codex" marker
        if (line === "codex") {
          flushCmd();
          flushNarrative(false);
          flushThought();
          continue;
        }

        // 3. Claude Code action marker (⏺)
        if (line.startsWith("⏺") || line.startsWith("•")) {
          flushThought();
          flushNarrative(false);
          flushCmd();

          const action = line.replace(/^[⏺•]\s*/, "").trim();
          if (action.match(/^bash:\s*/i)) {
            currentCmd = {
              cmd: action.replace(/^bash:\s*/i, "").trim(),
              outputLines: [],
              status: "completed",
              exitCode: 0,
            };
            continue;
          }
          if (action.match(/^(read file|reading):\s*/i)) {
            turnGroup.items.push({
              id: `buf-read-${turnGroup.items.length}`,
              type: "file_read",
              filePath: action.replace(/^(read file|reading):\s*/i, "").trim(),
              timestamp: baseTimestamp,
              turn: currentTurn || 1,
            });
            continue;
          }
          if (action.match(/^(edit file|edit|write file):\s*/i)) {
            turnGroup.items.push({
              id: `buf-edit-${turnGroup.items.length}`,
              type: "file_edit",
              filePath: action.replace(/^(edit file|edit|write file):\s*/i, "").trim(),
              timestamp: baseTimestamp,
              turn: currentTurn || 1,
            });
            continue;
          }
        }

        // Accumulate command output
        if (currentCmd) {
          if (line === "codex" || line.startsWith("⏺") || line === "exec") {
            flushCmd();
            i--;
          } else {
            currentCmd.outputLines.push(rawLine);
          }
          continue;
        }

        // Thinking trigger
        if (
          line.toLowerCase() === "thinking..." ||
          line.toLowerCase().startsWith("thinking:") ||
          line.toLowerCase().startsWith("thought:")
        ) {
          flushCmd();
          flushNarrative(false);
          const initial = line.replace(/^(thinking(\.\.\.|:)?|thought:)\s*/i, "").trim();
          if (initial) currentThought.push(initial);
          continue;
        }

        // Assistant narrative / explanation
        if (line.length > 0) {
          currentNarrative.push(rawLine);
        } else {
          flushNarrative(false);
        }
      }

      flushCmd();
      flushThought();
      flushNarrative(true);
    }

    return Array.from(turnGroups.values()).sort((a, b) => a.turn - b.turn);
  }, [events, terminalBuffer, task, currentTurn]);
}


function MarkdownBlock({ text }: { text: string }) {
  return (
    <div className="cw-chat-markdown">
      <Markdown
        remarkPlugins={markdownPlugins}
        skipHtml
        disallowedElements={["img"]}
        components={{
          a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

const markdownPlugins = [remarkGfm];

function CopyText({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (feedback === "idle") return;
    const timeout = window.setTimeout(() => setFeedback("idle"), 1800);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  };

  return (
    <span className="inline-flex shrink-0 items-center">
      <button type="button" className="cw-icon-button size-7" onClick={copy} aria-label={label} title={label}>
        {feedback === "copied" ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <span role="status" className={feedback === "failed" ? "text-xs text-rose-300" : "sr-only"}>
        {feedback === "copied" ? "Copied" : feedback === "failed" ? "Copy failed" : ""}
      </span>
    </span>
  );
}

type ConversationBlock =
  | { kind: "activity"; entries: StreamItem[]; id: string }
  | { kind: "message" | "completed" | "error"; item: StreamItem; id: string };

function conversationBlocks(items: StreamItem[]) {
  const blocks: ConversationBlock[] = [];
  for (const item of items) {
    if (item.type === "message" || item.type === "completed" || item.type === "error") {
      blocks.push({ kind: item.type, item, id: item.id });
      continue;
    }
    const previous = blocks.at(-1);
    if (previous?.kind === "activity") previous.entries.push(item);
    else blocks.push({ kind: "activity", entries: [item], id: item.id });
  }
  return blocks;
}

function ActivityEntry({ item }: { item: StreamItem }) {
  let label: string;
  let detail: string | undefined;
  let Icon = Activity;

  switch (item.type) {
    case "command":
      Icon = Terminal;
      label = "Run command";
      detail = item.command;
      break;
    case "file_edit":
      Icon = FileDiff;
      label = item.changeKind === "add" ? "Created" : item.changeKind === "delete" ? "Deleted" : "Edited";
      detail = item.filePath;
      break;
    case "file_read":
      Icon = FileText;
      label = "Read";
      detail = item.filePath;
      break;
    case "search":
      Icon = Search;
      label = "Searched";
      detail = item.query || item.filePath;
      break;
    case "thought":
      label = "Reasoning";
      break;
    case "diff_update":
      Icon = FileDiff;
      label = item.content?.trim() ? "Working tree updated" : "No changes against the base branch";
      break;
    default:
      label = item.title || "Task status updated";
  }

  const row = (
    <>
      <Icon size={14} className="shrink-0" />
      <span className={detail ? "shrink-0" : "min-w-0 truncate"} title={label}>{label}</span>
      {detail && <code className="min-w-0 flex-1 truncate text-zinc-300" title={detail}>{detail}</code>}
      {item.status === "running" && <span className="ml-auto shrink-0 text-xs text-zinc-400">Running</span>}
      {item.status === "failed" && (
        <span className="ml-auto shrink-0 text-xs text-rose-300">
          {item.exitCode === undefined ? "Failed" : `Exit ${item.exitCode}`}
        </span>
      )}
    </>
  );

  if (!(item.type === "thought" && item.content) && !item.output && !item.command) {
    return <div className="cw-activity-entry">{row}</div>;
  }

  return (
    <details className="cw-activity-disclosure">
      <summary className="cw-activity-entry">
        {row}
        <ChevronRight size={13} className="cw-disclosure-chevron ml-auto shrink-0" />
      </summary>
      <div className="cw-activity-details">
        {item.type === "thought" && item.content && <MarkdownBlock text={item.content} />}
        {item.command && (
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-zinc-200">{item.command}</code>
            <CopyText text={item.command} label="Copy command" />
          </div>
        )}
        {item.output && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{item.output}</pre>}
      </div>
    </details>
  );
}

function TaskActivity({
  entries,
  onReviewChanges,
}: {
  entries: StreamItem[];
  onReviewChanges?: () => void;
}) {
  const hasFailure = entries.some((item) => item.status === "failed");
  const hasChanges = entries.some((item) => (item.type === "diff_update" && item.content?.trim()) || item.type === "file_edit");

  return (
    <details className="cw-activity-disclosure">
      <summary className="cw-activity-summary">
        <ChevronRight size={14} className="cw-disclosure-chevron shrink-0" />
        <span>Activity</span>
        <span className="text-zinc-500">{entries.length}</span>
        {hasFailure && <span className="ml-auto text-xs text-rose-300">Action failed</span>}
      </summary>
      <div className="ml-2 border-l border-line pl-2 sm:ml-3 sm:pl-3">
        {entries.map((item) => <ActivityEntry key={item.id} item={item} />)}
        {hasChanges && onReviewChanges && (
          <button type="button" onClick={onReviewChanges} className="cw-composer-trigger mt-1 px-2 py-1.5 text-xs text-accent">
            Review changes
          </button>
        )}
      </div>
    </details>
  );
}

export function AgentStreamView({
  task,
  status,
  currentTurn,
  events,
  terminalBuffer,
  diff,
  pullRequestUrl,
  onSwitchTab,
  hidden,
}: AgentStreamViewProps) {
  const turnGroups = useProcessedStreamItems({ events, terminalBuffer, task, currentTurn });
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const transcriptId = useId();
  const provider = task.harness ?? (task.model.toLowerCase().includes("claude") ? "claude" : "codex");
  const agentName = { antigravity: "Google Antigravity", claude: "Claude Code", codex: "Codex", opencode: "OpenCode" }[provider];
  const modelName = AVAILABLE_MODELS.find((model) => model.id === task.model)?.name ?? task.model;
  const modelDetail = [task.model === provider ? null : modelName, task.reasoningEffort ? `${task.reasoningEffort} effort` : null].filter(Boolean).join(" · ");
  const isWorking = status === "running" || status === "provisioning" || status === "cloning";

  const tokenUsage = useMemo(() => {
    let input = 0;
    let output = 0;
    let cached = 0;
    for (const event of events) {
      if (event.type === "usage") {
        input += event.inputTokens;
        output += event.outputTokens;
        cached += event.cachedInputTokens ?? 0;
      }
    }
    return input + output > 0 ? { input, output, cached } : null;
  }, [events]);

  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!hidden && atBottom && viewport) viewport.scrollTop = viewport.scrollHeight;
  }, [turnGroups, atBottom, hidden]);

  const trackScroll = () => {
    const viewport = scrollViewportRef.current;
    if (viewport) setAtBottom(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 60);
  };

  const jumpToLatest = () => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: reduceMotion ? "instant" : "smooth" });
    if (reduceMotion) setAtBottom(true);
  };

  const formatTokens = (count: number) => count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
  const statusLabel = status === "provisioning" ? "Starting sandbox…" :
    status === "cloning" ? "Preparing repository…" :
    status === "pending" ? "Waiting for an agent…" : "Agent working…";

  return (
    <section hidden={hidden} aria-label="Conversation" className={hidden ? undefined : "relative flex min-h-0 flex-1 flex-col"}>
      <div
        id={transcriptId}
        ref={scrollViewportRef}
        onScroll={trackScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 sm:px-6"
      >
        <div className="mx-auto w-full max-w-[var(--workspace-content-width)] space-y-9 pt-6 pb-10 sm:pt-8">
          {turnGroups.map((group) => (
            <article key={group.turn} aria-label={`Turn ${group.turn}`} className="space-y-4">
              <div className="ml-auto w-fit min-w-0 max-w-[92%] sm:max-w-[80%]">
                <div className="mb-1 flex items-center justify-end gap-1 text-xs text-zinc-400">
                  <span>You</span>
                  <CopyText text={group.prompt} label="Copy prompt" />
                </div>
                <p className="rounded-2xl rounded-tr-md border border-line bg-elevated px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-zinc-100">{group.prompt}</p>
              </div>

              {conversationBlocks(group.items).map((block) => {
                if (block.kind === "activity") {
                  return <TaskActivity key={block.id} entries={block.entries} onReviewChanges={diff && onSwitchTab ? () => onSwitchTab("diff") : undefined} />;
                }

                const { item } = block;
                if (block.kind === "message") {
                  return (
                    <div key={block.id} className="cw-chat-message grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3">
                      <span className="mt-1 grid size-7 place-items-center rounded-lg border border-line bg-panel">
                        <ProviderIcon provider={provider} size={17} />
                      </span>
                      <div className="min-w-0">
                        <div className="mb-1 flex min-h-7 items-center gap-2">
                          <span className="shrink-0 text-sm font-medium text-zinc-100">{agentName}</span>
                          {modelDetail && <span className="truncate text-xs text-zinc-400" title={modelDetail}>{modelDetail}</span>}
                          {item.content && <CopyText text={item.content} label="Copy response" />}
                        </div>
                        <MarkdownBlock text={item.content || ""} />
                      </div>
                    </div>
                  );
                }

                if (block.kind === "error") {
                  return (
                    <div key={block.id} role="alert" className="rounded-lg border border-rose-900/45 bg-rose-950/20 px-3 py-2.5 text-sm text-rose-200">
                      <div className="flex items-center gap-2 font-medium"><AlertCircle size={15} /> Execution failed</div>
                      {item.content && <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.content}</p>}
                    </div>
                  );
                }

                return (
                  <div key={block.id} className="space-y-2 border-t border-line pt-3 text-sm text-zinc-400">
                    <div className="flex items-center gap-2"><Check size={15} className="text-emerald-300" /> Turn {item.turn} complete</div>
                    {item.content && <MarkdownBlock text={item.content} />}
                    {pullRequestUrl && (
                      <a href={pullRequestUrl} target="_blank" rel="noreferrer" className="cw-button cw-button-secondary">
                        <GitPullRequest size={14} /> Pull request <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                );
              })}
            </article>
          ))}

          {(isWorking || status === "pending") && (
            <div className="flex items-center gap-2.5 py-1 text-sm text-zinc-400">
              <span className="cw-working-dot size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
              <span>{statusLabel}</span>
            </div>
          )}

          {tokenUsage && (
            <details className="cw-activity-disclosure text-xs text-zinc-400">
              <summary className="cw-activity-summary">
                <ChevronRight size={14} className="cw-disclosure-chevron shrink-0" />
                Token usage
              </summary>
              <div className="flex flex-wrap gap-x-4 gap-y-1 px-6 py-1">
                <span title={tokenUsage.input.toLocaleString()}>{formatTokens(tokenUsage.input)} input</span>
                <span title={tokenUsage.output.toLocaleString()}>{formatTokens(tokenUsage.output)} output</span>
                {tokenUsage.cached > 0 && <span title={tokenUsage.cached.toLocaleString()}>{formatTokens(tokenUsage.cached)} cached</span>}
              </div>
            </details>
          )}
        </div>
      </div>

      {!atBottom && (
        <button
          type="button"
          onClick={jumpToLatest}
          aria-controls={transcriptId}
          className="cw-button cw-button-secondary absolute bottom-3 left-1/2 z-10 -translate-x-1/2 shadow-sm"
        >
          <ArrowDown size={14} /> Jump to latest
        </button>
      )}
    </section>
  );
}
