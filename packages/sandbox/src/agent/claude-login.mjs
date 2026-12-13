// Runs only in a new, empty VM. The official CLI owns the browser flow,
// local credential store, and token refresh. Only its terminal receives input.
import { spawn } from "node:child_process";
import { generateKeyPairSync, privateDecrypt } from "node:crypto";
import { createInterface } from "node:readline";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const cli = spawn("/home/user/.local/bin/claude", ["auth", "login", "--claudeai"], {
  stdio: ["pipe", "pipe", "pipe"],
});
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  try {
    const bytes = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(line, "base64"));
    cli.stdin.write(bytes);
    cli.stdin.write("\n");
  } catch {
    cli.kill();
  }
});

// Publish only the CLI's browser link and the ephemeral terminal public key.
// Never forward CLI diagnostics or account information.
let output = "";
let ready = false;
function onOutput(chunk) {
  if (ready) return;
  output += chunk.toString();
  const url = output.match(/https:\/\/claude\.ai\/oauth\/authorize\?[^\s]+(?=\s)/)?.[0];
  if (!url) return;
  ready = true;
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  console.log(JSON.stringify({ url, key }));
}
cli.stdout.on("data", onOutput);
cli.stderr.on("data", onOutput);
cli.once("error", () => process.exit(1));
cli.once("close", (code) => process.exit(code ?? 1));
