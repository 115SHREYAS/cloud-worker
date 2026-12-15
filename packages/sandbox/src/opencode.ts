import { readFile } from "node:fs/promises";
import { OPENCODE_GO_MODEL, OpenCodeModelSchema } from "@cloud-worker/shared";
import type { SandboxManager } from "./sandbox";

export const OPENCODE_DIR = "/home/user/.cloud-worker/opencode";
export const OPENCODE_RUNNER = `${OPENCODE_DIR}/runner.mjs`;
const PROXY_PROVIDER = "cloud-worker-go";
export function openCodeRuntimeModel(model: string = OPENCODE_GO_MODEL) {
  const parsed = OpenCodeModelSchema.parse("opencode-go/" + model);
  return PROXY_PROVIDER + "/" + parsed.model;
}

// This is the Linux x64 binary package selected by @opencode/cli@2.4.5.
const VERSION = "2.4.5";
const RELEASE_URL = `https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-${VERSION}.tgz`;
const RELEASE_SHA512 = "Y5N2G9CK3OyyNA32y4kI/zuQytLAeOJAWBJB/GGJVtSz7cZ1w2HM+mRd1GKuU51+8tQUrhLEmq96uaCfJF0mMQ==";

export async function prepareOpenCode(
  sandbox: SandboxManager, proxyBaseUrl: string, model: string = OPENCODE_GO_MODEL,
  servers: { name: string; allowedTools: string[] }[] = [],
): Promise<void> {
  const tools = servers.flatMap(({ name, allowedTools }) => allowedTools.map((tool) =>
    name + "_" + tool.replace(/[^a-zA-Z0-9_-]/g, "_")));
  const config = {
    model: openCodeRuntimeModel(model),
    update: "disable",
    providers: {
      [PROXY_PROVIDER]: {
        name: "OpenCode Go",
        env: ["CLOUD_WORKER_OPENCODE_TOKEN"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: proxyBaseUrl },
        models: { [model]: { name: model, tool_call: true } },
      },
    },
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...["read", "edit", "glob", "grep", "shell", ...tools].map((action) => ({ action, resource: "*", effect: "allow" })),
    ],
    policies: [
      { action: "plugin.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "*", effect: "deny" },
      ...servers.map(({ name }) => ({ action: "mcp.use", resource: name, effect: "allow" })),
      { action: "skill.use", resource: "*", effect: "deny" },
      { action: "integration.connect", resource: "*", effect: "deny" },
      { action: "integration.use", resource: "*", effect: "deny" },
      { action: "integration.use", resource: PROXY_PROVIDER, effect: "allow" },
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: PROXY_PROVIDER, effect: "allow" },
      { action: "tool.use", resource: "*", effect: "deny" },
      ...["read:*", "edit:*", "glob:*", "grep:*", "shell:*", ...tools.map((tool) => tool + ":*")].map((resource) => ({
        action: "tool.use", resource, effect: "allow",
      })),
    ],
  };
  await sandbox.writeFile(`${OPENCODE_DIR}/managed.json`, JSON.stringify(config));
  const install = await sandbox.exec(`
set -eu
test "$(uname -m)" = x86_64
umask 077
mkdir -p '${OPENCODE_DIR}/home'
chmod 700 '${OPENCODE_DIR}'
sudo -n install -d /etc/opencode
sudo -n install -m 644 '${OPENCODE_DIR}/managed.json' /etc/opencode/opencode.json
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl -fsSL --connect-timeout 15 --max-time 110 --retry 2 --proto '=https' -o "$archive" '${RELEASE_URL}'
test "$(openssl dgst -sha512 -binary "$archive" | base64 -w0)" = '${RELEASE_SHA512}'
tar -xzf "$archive" --strip-components=2 -C '${OPENCODE_DIR}' package/bin/opencode
test -x '${OPENCODE_DIR}/opencode'
`, { cwd: "/home/user", timeoutMs: 150_000 });
  if (install.exitCode !== 0) throw new Error("Could not install the verified OpenCode runtime in the sandbox.");

  await Promise.all([
    sandbox.writeFile(OPENCODE_RUNNER, await readFile(new URL("./agent/opencode-runner.mjs", import.meta.url), "utf8")),
    sandbox.writeFile(`${OPENCODE_DIR}/acp-runner.mjs`, await readFile(new URL("./agent/acp-runner.mjs", import.meta.url), "utf8")),
  ]);
}
