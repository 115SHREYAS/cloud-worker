import type { SandboxManager } from "@cloud-worker/sandbox";

export async function initializeAntigravitySample(sandbox: SandboxManager): Promise<void> {
  await sandbox.writeFile("/workspace/README.md", "# Cloud Worker sample\n\nA small JavaScript greeting module. Run `node --test` from this directory.\n");
  await sandbox.writeFile("/workspace/greeting.mjs", 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n');
  await sandbox.writeFile("/workspace/greeting.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { greet } from "./greeting.mjs";

test("greets a person by name", () => {
  assert.equal(greet("Avery"), "Hello, Avery!");
});
`);
  const result = await sandbox.exec("git init -b main && git add -- README.md greeting.mjs greeting.test.mjs && git commit -m 'Initialize sample repository'", { cwd: "/workspace" });
  if (result.exitCode !== 0) throw new Error("Could not initialize the Antigravity sample repository.");
}
