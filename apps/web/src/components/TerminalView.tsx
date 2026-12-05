"use client";

import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Copy, Check, Eraser, ArrowDown, Terminal as TerminalIcon } from "lucide-react";

interface TerminalViewProps {
  buffer: string;
  onClear?: () => void;
}

export function TerminalView({ buffer, onClear }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const writtenLengthRef = useRef<number>(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;

    // Initialize xterm instance
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: 13,
      lineHeight: 1.4,
      fontFamily: "var(--font-geist-mono), monospace",
      theme: {
        background: "#09090b", // zinc-950
        foreground: "#f4f4f5", // zinc-100
        cursor: "#3b82f6", // blue-500
        cursorAccent: "#09090b",
        selectionBackground: "#3f3f46", // zinc-700
        black: "#18181b",
        red: "#ef4444",
        green: "#22c55e",
        yellow: "#eab308",
        blue: "#3b82f6",
        magenta: "#ec4899",
        cyan: "#06b6d4",
        white: "#f4f4f5",
        brightBlack: "#71717a",
        brightRed: "#f87171",
        brightGreen: "#4ade80",
        brightYellow: "#fde047",
        brightBlue: "#60a5fa",
        brightMagenta: "#f472b6",
        brightCyan: "#22d3ee",
        brightWhite: "#ffffff",
      },
      convertEol: true,
      disableStdin: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    // Mount terminal instance into the DOM container
    term.open(containerRef.current);

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;
    writtenLengthRef.current = 0;

    // Initial banner
    term.writeln("\x1b[90m┌──────────────────────────────────────────────────────────┐\x1b[0m");
    term.writeln("\x1b[90m│\x1b[0m \x1b[1;36mCloud Worker MicroVM Session\x1b[0m \x1b[90m|\x1b[0m \x1b[32mDirect In-Guest Stream\x1b[0m  \x1b[90m│\x1b[0m");
    term.writeln("\x1b[90m└──────────────────────────────────────────────────────────┘\x1b[0m\r\n");

    // Write existing buffer immediately on mount if available
    if (buffer) {
      term.write(buffer);
      writtenLengthRef.current = buffer.length;
    }

    const fitTimer = setTimeout(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit errors if element not visible yet
      }
    }, 50);

    // Resize handling
    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // Ignore fit errors if element not visible
      }
    });

    resizeObserver.observe(containerRef.current);

    return () => {
      clearTimeout(fitTimer);
      resizeObserver.disconnect();
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Write new chunks incrementally
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;

    if (buffer.length < writtenLengthRef.current) {
      // Buffer was cleared or reset
      term.reset();
      writtenLengthRef.current = 0;
    }

    if (buffer.length > writtenLengthRef.current) {
      const newChunk = buffer.slice(writtenLengthRef.current);
      term.write(newChunk);
      writtenLengthRef.current = buffer.length;
    }
  }, [buffer]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(buffer);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy terminal buffer:", err);
    }
  };

  const handleScrollToBottom = () => {
    terminalRef.current?.scrollToBottom();
  };

  const handleClear = () => {
    terminalRef.current?.clear();
    if (onClear) onClear();
  };

  return (
    <div className="flex h-full min-h-56 flex-col overflow-hidden rounded-lg border border-line bg-background">
      {/* Terminal Toolbar */}
      <div className="flex items-center justify-between gap-2 border-b border-line bg-panel px-3 py-1 text-xs text-zinc-400 select-none">
        <div className="flex min-w-0 items-center gap-2 text-zinc-300">
          <TerminalIcon size={15} className="shrink-0 text-zinc-400" />
          <span className="truncate font-medium">Sandbox output</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleScrollToBottom}
            title="Scroll to bottom" aria-label="Scroll to bottom"
            className="cw-icon-button"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            title="Copy terminal buffer" aria-label="Copy terminal buffer"
            className="cw-icon-button"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-blue-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleClear}
            title="Clear terminal" aria-label="Clear terminal"
            className="cw-icon-button"
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal Viewport */}
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden p-3" />
    </div>
  );
}
