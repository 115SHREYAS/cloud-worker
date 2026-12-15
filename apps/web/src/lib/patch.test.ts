import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePatch } from "./patch";

test("groups replacements for split view and resets both line numbers at each hunk", () => {
  const [file] = parsePatch(`diff --git a/src/foo.ts b/src/foo.ts
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -2,2 +2,3 @@
-const name = "one";
+const name = "two";
+run();
 done();
@@ -22 +23 @@
---old
+++new
\\ No newline at end of file
`);
  assert.deepEqual([file.fileName, file.additions, file.deletions], ["src/foo.ts", 3, 2]);
  const [first, second] = file.blocks.filter(b => b.kind === "change");
  assert.deepEqual(first.removed[0].highlight, [14, 17]);
  assert.deepEqual(first.added.map(line => line.after), [2, 3]);
  assert.deepEqual(file.blocks[2], { kind: "context", line: { kind: "context", before: 3, after: 4, text: "done();" } });
  assert.deepEqual([second.removed[0].before, second.added[0].after], [22, 23]);
  assert.equal(file.blocks.at(-1)?.kind, "meta");
});

test("handles Git's quoted UTF-8 paths, empty files, renames and binary diffs", () => {
  const files = parsePatch(String.raw`diff --git "a/caf\303\251" "b/caf\303\251"
new file mode 100644
diff --git a/old b/new name
similarity index 100%
rename from old
rename to new name
diff --git a/p.png b/p.png
Binary files a/p.png and b/p.png differ
`);
  assert.deepEqual(files.map(f => [f.fileName, f.kind]), [
    ["café", "Added"], ["new name", "Renamed"], ["p.png", "Binary"],
  ]);
  assert.equal(files[0].blocks.length, 0);
  assert.equal(files[1].blocks.at(-1)?.kind, "meta");
  assert.deepEqual(parsePatch("  "), []);
});
