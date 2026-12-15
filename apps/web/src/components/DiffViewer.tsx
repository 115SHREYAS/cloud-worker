"use client";

import { memo, useId, useMemo, useState } from "react";
import {
  Check, ChevronDown, ChevronRight, Columns2, Download, File, FileDiff,
  PanelLeft, Plus, Rows2, Search,
} from "lucide-react";
import { parsePatch, type CodeLine, type FilePatch } from "../lib/patch";
import { CopyText } from "./CopyText";
import styles from "./DiffViewer.module.css";

interface DiffViewerProps {
  diff: string;
  onMention?: (location: string) => void;
}

function ChangeCount({ additions, deletions }: Pick<FilePatch, "additions" | "deletions">) {
  const total = additions + deletions;
  const filled = Math.min(total, 5);
  const green = additions && deletions
    ? Math.max(1, Math.min(filled - 1, Math.round(filled * additions / total)))
    : additions ? filled : 0;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-xs font-semibold">
      <span className="text-[#56d364]">+{additions}</span>
      <span className="text-[#ff7b72]">−{deletions}</span>
      <span className="hidden gap-px @xl:inline-flex" aria-hidden="true">
        {[0, 1, 2, 3, 4].map(i => <span key={i} className={"size-2 " +
          (i < green ? "bg-[#3fb950]" : i < filled ? "bg-[#f85149]" : "border border-zinc-700 bg-zinc-800")} />)}
      </span>
    </span>
  );
}

type CodeProps = Pick<DiffViewerProps, "onMention"> & { file: FilePatch; split: boolean };

function CodeCell({ line, side, file, onMention }: Omit<CodeProps, "split"> & {
  line?: CodeLine;
  side: "before" | "after" | "both";
}) {
  if (!line) return <div className={styles.empty} aria-hidden="true" />;
  const original = side === "before" && line.kind === "context" && line.before !== line.after;
  const number = original ? line.before : line.after ?? line.before;
  const location = file.fileName + ":" + number + (line.kind === "delete" ? " (removed)" : original ? " (original)" : "");
  const numbers = <>
    {side !== "after" && <span>{line.before}</span>}
    {side !== "before" && <span>{line.after}</span>}
  </>;
  const { text, highlight } = line;
  return (
    <div className={styles.cell} data-kind={line.kind}>
      {onMention ? (
        <button type="button" className={styles.numbers} aria-label={"Reference " + location}
          title="Add line to follow-up" onClick={() => onMention(location)}>
          {numbers}<Plus size={16} aria-hidden="true" />
        </button>
      ) : <span className={styles.numbers}>{numbers}</span>}
      <span className={styles.sign}>{line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " "}</span>
      <span className={styles.code}>{highlight ? <>
        {text.slice(0, highlight[0])}<mark>{text.slice(...highlight)}</mark>{text.slice(highlight[1])}
      </> : text}</span>
    </div>
  );
}

const FileBody = memo(function FileBody({ file, split, onMention }: CodeProps) {
  const props = { file, onMention };
  return (
    <div className={styles.patch} data-split={split}>
      {!file.blocks.length && <div className={styles.meta}>{file.kind} empty file</div>}
      {file.blocks.map((block, index) => {
        if (block.kind === "change") {
          const { removed, added } = block;
          if (!split) return [...removed, ...added].map((line, i) =>
            <CodeCell key={i} {...props} line={line} side="both" />);
          return Array.from({ length: Math.max(removed.length, added.length) }, (_, i) => (
            <div className={styles.pair} key={i}>
              <CodeCell {...props} line={removed[i]} side="before" />
              <CodeCell {...props} line={added[i]} side="after" />
            </div>
          ));
        }
        if (block.kind === "context") {
          return split ? (
            <div className={styles.pair} key={index}>
              <CodeCell {...props} line={block.line} side="before" />
              <CodeCell {...props} line={block.line} side="after" />
            </div>
          ) : <CodeCell key={index} {...props} line={block.line} side="both" />;
        }
        return <div key={index} className={styles[block.kind]}>{block.text}</div>;
      })}
    </div>
  );
});

function FileList({ files, viewed, jump }: {
  files: FilePatch[];
  viewed: Set<number>;
  jump: (index: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const query = filter.toLowerCase().trim();
  const matches = files.map((file, index) => ({ file, index }))
    .filter(({ file }) => file.fileName.toLowerCase().includes(query));
  return (
    <nav className="sticky top-0 hidden max-h-[calc(100cqh-2rem)] w-56 shrink-0 flex-col gap-2 @4xl:flex" aria-label="Changed files">
      <label className="flex items-center gap-2 rounded-md border border-line bg-panel px-2.5 py-2 text-zinc-400 focus-within:border-accent">
        <Search size={14} />
        <input type="search" placeholder="Filter changed files" aria-label="Filter changed files"
          value={filter} onChange={event => setFilter(event.target.value)}
          className="min-w-0 flex-1 text-zinc-100 outline-none placeholder:text-zinc-400" />
      </label>
      <div className="overflow-y-auto">
        {!matches.length && <p className="p-2 text-zinc-400">No matching files</p>}
        {matches.map(({ file, index }) => (
          <button key={index} type="button" onClick={() => jump(index)} title={file.fileName}
            className="cw-composer-trigger flex w-full items-center gap-2 px-2 py-2 text-left text-zinc-300">
            {viewed.has(index) ? <Check className="shrink-0 text-green-400" size={14} aria-label="Viewed" /> :
              <File size={14} className="shrink-0 text-zinc-400" />}
            <span dir="rtl" className="truncate"><bdi dir="ltr">{file.fileName}</bdi></span>
          </button>
        ))}
      </div>
    </nav>
  );
}

function toggleMember(set: Set<number>, index: number) {
  const next = new Set(set);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  return next;
}

export function DiffViewer({ diff, onMention }: DiffViewerProps) {
  const id = useId();
  const files = useMemo(() => parsePatch(diff), [diff]);
  const [split, setSplit] = useState(false);
  const [showFiles, setShowFiles] = useState(true);
  const [collapsed, setCollapsed] = useState(new Set<number>());
  const [viewed, setViewed] = useState(new Set<number>());

  function jump(index: number) {
    if (collapsed.has(index)) setCollapsed(toggleMember(collapsed, index));
    requestAnimationFrame(() => {
      const header = document.getElementById(id + index);
      header?.focus({ preventScroll: true });
      header?.scrollIntoView({ block: "start" });
    });
  }

  function download() {
    const url = URL.createObjectURL(new Blob([diff], { type: "text/x-diff" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "changes.diff";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  if (!files.length) {
    return (
      <div className="flex flex-col items-center rounded-lg border border-dashed border-line p-12 text-center text-zinc-400">
        <FileDiff size={22} className="mb-3" />
        <p className="text-sm font-medium">No changes yet</p>
        <p className="mt-1 text-xs">Changes from the agent will appear here.</p>
      </div>
    );
  }

  return (
    <div className="@container space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-line pt-3">
        <div className="flex items-center gap-3">
          {files.length > 1 && <button type="button" title="Toggle file list" aria-label="Toggle file list"
            onClick={() => setShowFiles(!showFiles)} aria-pressed={showFiles}
            className="cw-icon-button hidden border border-line aria-pressed:bg-elevated @4xl:grid"><PanelLeft size={16} /></button>}
          <span className="relative inline-flex items-center gap-1 rounded text-sm font-semibold focus-within:outline-2 focus-within:outline-accent">
            {files.length} {files.length === 1 ? "file" : "files"} changed
            {files.length > 1 && (
              <span className={showFiles ? "@4xl:hidden" : ""}>
                <ChevronDown size={14} />
                <select aria-label="Jump to file" value="" className="absolute inset-0 w-full cursor-pointer opacity-0"
                  onChange={event => jump(Number(event.target.value))}>
                  <option value="" disabled>Jump to file…</option>
                  {files.map((file, index) => <option key={index} value={index}>{file.fileName} (+{file.additions} −{file.deletions})</option>)}
                </select>
              </span>
            )}
          </span>
          <ChangeCount additions={files.reduce((n, f) => n + f.additions, 0)}
            deletions={files.reduce((n, f) => n + f.deletions, 0)} />
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-1">
          <span className="mr-1 text-zinc-400 @xl:mr-2" role="status">{viewed.size} / {files.length} viewed</span>
          <div role="group" aria-label="Diff view" className="mr-1 flex rounded-md border border-line bg-panel p-0.5">
            {[{ label: "Unified", icon: Rows2, value: false }, { label: "Split", icon: Columns2, value: true }].map(({ label, icon: Icon, value }) => (
              <button key={label} type="button" onClick={() => setSplit(value)} aria-pressed={value === split}
                className="flex cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 text-zinc-400 hover:text-white aria-pressed:bg-zinc-800 aria-pressed:text-white">
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>
          <CopyText label="Copy raw diff" text={diff} />
          <button type="button" className="cw-icon-button" aria-label="Download patch" title="Download patch" onClick={download}>
            <Download size={15} />
          </button>
        </div>
      </div>

      <div className="flex items-start gap-4">
        {files.length > 1 && showFiles && <FileList {...{ files, viewed, jump }} />}
        <div className="min-w-0 flex-1 space-y-4">
          {files.map((file, index) => {
            const open = !collapsed.has(index);
            const checked = viewed.has(index);
            return (
              <section key={index} id={id + index} tabIndex={-1} aria-label={file.fileName}
                className="scroll-mt-1 rounded-lg border border-zinc-800 bg-panel">
                <div className={"sticky top-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-1 bg-elevated px-2 py-1.5 " +
                  (open ? "rounded-t-lg border-b border-zinc-800" : "rounded-lg")}>
                  <div className="flex min-w-0 flex-1 basis-36 items-center gap-1">
                    <button type="button" aria-expanded={open} onClick={() => setCollapsed(toggleMember(collapsed, index))}
                      className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-1 py-1 text-left hover:text-accent">
                      {open ? <ChevronDown size={16} className="shrink-0" /> : <ChevronRight size={16} className="shrink-0" />}
                      <span className="font-mono font-medium [overflow-wrap:anywhere]">{file.fileName}</span>
                    </button>
                    <CopyText text={file.fileName} label={"Copy path for " + file.fileName} />
                  </div>
                  {file.kind !== "Modified" && <span className="text-zinc-400">{file.kind}</span>}
                  <div className="ml-auto flex items-center gap-3">
                    <ChangeCount {...file} />
                    <label title="Viewed" className={"flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 " +
                      (checked ? "border-blue-500/50 bg-blue-500/10 text-blue-200" : "border-zinc-700 text-zinc-300 hover:bg-zinc-800")}>
                      <input type="checkbox" checked={checked} className="accent-blue-500"
                        onChange={() => {
                          setViewed(toggleMember(viewed, index));
                          if (open !== checked) setCollapsed(toggleMember(collapsed, index));
                        }} />
                      <span className="sr-only @md:not-sr-only">Viewed</span>
                    </label>
                  </div>
                </div>
                {open && <FileBody {...{ file, split, onMention }} />}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
