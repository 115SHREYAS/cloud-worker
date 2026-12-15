"use client";

import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Copy, Check, Eraser, ArrowDown, Terminal as TerminalIcon } from "lucide-react";

interface TerminalViewProps {
  buffer: string;
  idle: boolean;
  onClear?: () => void;
}

export function TerminalView({ buffer, onClear, idle }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const hasOutput = buffer.length > 0;
  const writtenLengthRef = useRef<number>(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!containerRef.current || !hasOutput) return;

    // Initialize xterm instance
    const term = new Terminal({
      scrollback: 10000,
      cursorStyle: "bar",
      fontSize: 13,
      lineHeight: 1.4,
      fontFamily: getComputedStyle(containerRef.current).fontFamily,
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
    writtenLengthRef.current = 0;
    fitAddon.fit();
    const resizeObserver = new ResizeObserver(() => fitAddon.fit());
    resizeObserver.observe(containerRef.current);

    return () => {
      resizeObserver.disconnect();
      term.dispose();
      terminalRef.current = null;
    };
  }, [hasOutput]);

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
            disabled={!hasOutput} className="cw-icon-button"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            title="Copy terminal buffer" aria-label="Copy terminal buffer"
            disabled={!hasOutput} className="cw-icon-button"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-blue-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleClear}
            title="Clear terminal" aria-label="Clear terminal"
            disabled={!hasOutput} className="cw-icon-button"
          >
            <Eraser className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal Viewport */}
      {hasOutput ? (
        <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden bg-zinc-950 p-3 font-mono" />
      ) : (
        <p role="status" className="p-4 font-mono text-xs text-zinc-400">
          {idle ? "No sandbox output to show." : "Waiting for sandbox output…"}
        </p>
      )}
    </div>
  );
}
