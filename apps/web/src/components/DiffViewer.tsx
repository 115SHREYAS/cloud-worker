"use client";

import { useMemo, useState } from "react";
import { FileDiff, Copy, Check, Download } from "lucide-react";

interface DiffViewerProps {
  diff: string;
  onMention?: (location: string) => void;
}

// Git uses C escapes for special characters and octal bytes for non-ASCII paths.
function destinationPath(header: string) {
  const quoted = header.match(/ "b\/((?:[^"\\]|\\.)*)"$/);
  if (!quoted) return header.match(/ b\/(.+)$/)?.[1] ?? "modified-file";
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  return quoted[1].replace(/(?:\\[0-7]{3})+|\\(.)/g, (encoded, letter?: string) => {
    if (letter) return escapes[letter] ?? letter;
    const bytes = encoded.split("\\").slice(1).map(byte => parseInt(byte, 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

interface ParsedFileDiff {
  kind: string;
  fileName: string;
  additions: number;
  deletions: number;
  lines: Array<{
    type: "add" | "delete" | "hunk" | "context" | "meta";
    content: string;
    before?: number;
    after?: number;
  }>;
}

export function DiffViewer({ diff, onMention }: DiffViewerProps) {
  const [copied, setCopied] = useState(false);

  const parsedFiles = useMemo<ParsedFileDiff[]>(() => {
    if (!diff || !diff.trim()) return [];

    const files: ParsedFileDiff[] = [];
    const rawChunks = diff.split(/^diff --git /m).filter(Boolean);

    for (const chunk of rawChunks) {
      const fullChunk = `diff --git ${chunk}`;
      const rawLines = fullChunk.split("\n");

      const fileName = destinationPath(rawLines[0] ?? "");

      let additions = 0;
      let deletions = 0;

      let before = 0;
      let after = 0;
      let inHunk = false;
      const lines: ParsedFileDiff["lines"] = [];
      for (const content of rawLines) {
        const hunk = content.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunk) {
          before = Number(hunk[1]);
          after = Number(hunk[2]);
          inHunk = true;
          lines.push({ type: "hunk", content });
        } else if (inHunk && content.startsWith("+")) {
          additions++;
          lines.push({ type: "add", content, after: after++ });
        } else if (inHunk && content.startsWith("-")) {
          deletions++;
          lines.push({ type: "delete", content, before: before++ });
        } else if (inHunk && content.startsWith(" ")) {
          lines.push({ type: "context", content, before: before++, after: after++ });
        } else if (content && !/^(diff --git|index |--- |\+\+\+ )/.test(content)) {
          lines.push({ type: "meta", content });
        }
      }
      const kind = /^Binary files /m.test(chunk) ? "Binary" : /^rename from /m.test(chunk) ? "Renamed" :
        /^new file mode /m.test(chunk) ? "Added" : /^deleted file mode /m.test(chunk) ? "Deleted" : "Modified";
      files.push({ kind, fileName, additions, deletions, lines });
    }

    return files;
  }, [diff]);

  const download = () => {
    const url = URL.createObjectURL(new Blob([diff], { type: "text/x-diff" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "changes.diff";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy diff:", err);
    }
  };

  if (!diff || !diff.trim() || parsedFiles.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-center text-zinc-500 rounded-xl border border-dashed border-zinc-800 bg-zinc-950/40">
        <FileDiff size={22} className="mb-3 text-zinc-400" />
        <p className="text-sm font-medium text-zinc-400">No changes yet</p>
        <p className="text-xs text-zinc-600 mt-1">
          Changes from the agent will appear here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Diff Controls Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-zinc-300">
            {parsedFiles.length} {parsedFiles.length === 1 ? "file" : "files"} changed
          </span>
          <span className="text-emerald-400 font-mono">
            +{parsedFiles.reduce((acc, f) => acc + f.additions, 0)} additions
          </span>
          <span className="text-rose-400 font-mono">
            -{parsedFiles.reduce((acc, f) => acc + f.deletions, 0)} deletions
          </span>
        </div>

        <div className="flex gap-1">
          <button type="button" onClick={download} className="cw-composer-trigger flex items-center gap-1.5 px-2 py-1 text-zinc-300">
            <Download size={14} /> Download
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="cw-composer-trigger flex items-center gap-1.5 px-2 py-1 text-zinc-300"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span>Copied patch</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy raw diff</span>
              </>
            )}
          </button>
        </div>
      </div>

      {onMention && <p className="text-xs text-zinc-400">Select a line number to reference it in your follow-up.</p>}
      {parsedFiles.length > 1 && (
        <select aria-label="Jump to file" defaultValue="" className="w-full rounded-md border border-line bg-panel px-2 py-2 text-xs text-zinc-300"
          onChange={event => {
            const file = document.getElementById("change-" + event.target.value);
            if (file instanceof HTMLDetailsElement) {
              file.open = true;
              file.scrollIntoView({ block: "start" });
            }
            event.target.value = "";
          }}>
          <option value="" disabled>Jump to file…</option>
          {parsedFiles.map((file, index) => <option key={index} value={index}>{file.fileName} (+{file.additions} −{file.deletions})</option>)}
        </select>
      )}
      {/* File Diffs */}
      <div className="space-y-4">
        {parsedFiles.map((file, fileIdx) => (
          <details open id={"change-" + fileIdx}
            key={`file-${fileIdx}`}
            className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden font-mono text-xs shadow-sm"
          >
            {/* File Header */}
            <summary className="flex cursor-pointer items-center justify-between gap-2 px-4 py-2 bg-zinc-900/90 border-b border-zinc-800">
              <div className="flex items-center gap-2">
                <span className="text-zinc-400">{file.kind}</span>
                <span className="break-all font-medium text-zinc-200">{file.fileName}</span>
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <span className="text-emerald-400">+{file.additions}</span>
                <span className="text-rose-400">-{file.deletions}</span>
              </div>
            </summary>
            <div className="overflow-x-auto py-1 leading-relaxed">
              <div className="w-max min-w-full">
                {file.lines.map((line, index) => {
                  const color = line.type === "add" ? "bg-emerald-950/40 text-emerald-300" :
                    line.type === "delete" ? "bg-rose-950/40 text-rose-300" :
                    line.type === "hunk" ? "bg-cyan-950/40 text-cyan-300" :
                    line.type === "meta" ? "text-zinc-500" : "text-zinc-300";
                  const number = line.after ?? line.before;
                  const location = file.fileName + ":" + number + (line.type === "delete" ? " (removed)" : "");
                  const numbers = (
                    <>
                      <span className="w-12 select-none pr-2 text-right">{line.before}</span>
                      <span className="mr-3 w-12 select-none border-r border-line pr-2 text-right">{line.after}</span>
                    </>
                  );
                  return (
                    <div key={index} className={"flex whitespace-pre pr-4 " + color}>
                      {number && onMention ? (
                        <button type="button" aria-label={"Reference " + location} title="Add to follow-up"
                          className="flex cursor-pointer text-zinc-500 hover:bg-white/10 hover:text-accent"
                          onClick={() => onMention(location)}>{numbers}</button>
                      ) : <span className="flex text-zinc-500">{numbers}</span>}
                      {line.content}
                    </div>
                  );
                })}
              </div>
            </div>
          </details>
        ))}
      </div>
    </div>
  );
}
