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

export type CodeLine = {
  text: string;
  highlight?: [number, number];
} & (
  | { kind: "delete"; before: number; after?: never }
  | { kind: "add"; before?: never; after: number }
  | { kind: "context"; before: number; after: number }
);

type Block =
  | { kind: "hunk" | "meta"; text: string }
  | { kind: "context"; line: CodeLine }
  | { kind: "change"; removed: CodeLine[]; added: CodeLine[] };

export interface FilePatch {
  fileName: string;
  kind: "Added" | "Deleted" | "Renamed" | "Binary" | "Modified";
  additions: number;
  deletions: number;
  blocks: Block[];
}

// Highlight the changed middle of paired lines without running a second diff
// over the entire file. Avoid splitting UTF-16 surrogate pairs at either edge.
function markReplacement(oldLine: CodeLine, newLine: CodeLine) {
  const a = oldLine.text;
  const b = newLine.text;
  let start = 0;
  let end = 0;
  const limit = Math.min(a.length, b.length);
  while (start < limit && a[start] === b[start]) start++;
  if (start && /[\uD800-\uDBFF]/.test(a[start - 1])) start--;
  while (start + end < limit && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  if (end && /[\uDC00-\uDFFF]/.test(a[a.length - end])) end--;
  if (start + end < 2) return;
  oldLine.highlight = [start, a.length - end];
  newLine.highlight = [start, b.length - end];
}

export function parsePatch(diff: string): FilePatch[] {
  if (!diff.trim()) return [];
  const files: FilePatch[] = [];
  for (const chunk of diff.split(/^diff --git /m)) {
    if (!chunk.trim()) continue;
    const lines = chunk.split(/\r?\n/);
    const kind = /^Binary files /m.test(chunk) ? "Binary" : /^rename from /m.test(chunk) ? "Renamed" :
      /^new file mode /m.test(chunk) ? "Added" : /^deleted file mode /m.test(chunk) ? "Deleted" : "Modified";
    const file: FilePatch = {
      fileName: destinationPath(lines[0]), kind, additions: 0, deletions: 0, blocks: [],
    };
    let before = 0;
    let after = 0;
    let inHunk = false;
    for (const content of lines) {
      const hunk = content.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        before = Number(hunk[1]);
        after = Number(hunk[2]);
        inHunk = true;
        file.blocks.push({ kind: "hunk", text: content });
      } else if (inHunk && (content.startsWith("+") || content.startsWith("-"))) {
        const last = file.blocks.at(-1);
        const adding = content.startsWith("+");
        const change = last?.kind === "change" && (adding || !last.added.length)
          ? last : { kind: "change", removed: [], added: [] } satisfies Block;
        if (change !== last) file.blocks.push(change);
        const text = content.slice(1);
        if (adding) {
          file.additions++;
          const line: CodeLine = { kind: "add", text, after: after++ };
          const original = change.removed[change.added.length];
          if (original) markReplacement(original, line);
          change.added.push(line);
        } else {
          file.deletions++;
          change.removed.push({ kind: "delete", text, before: before++ });
        }
      } else if (inHunk && content.startsWith(" ")) {
        file.blocks.push({
          kind: "context",
          line: { kind: "context", text: content.slice(1), before: before++, after: after++ },
        });
      } else if (content && (inHunk || /^(Binary files |rename |copy |old mode |new mode |similarity index )/.test(content))) {
        file.blocks.push({ kind: "meta", text: content });
      }
    }
    files.push(file);
  }
  return files;
}
