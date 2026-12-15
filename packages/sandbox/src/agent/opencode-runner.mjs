import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAcp } from "./acp-runner.mjs";

const directory = fileURLToPath(new URL(".", import.meta.url));
const home = join(directory, "home");
const [, , promptPath, continued, model] = process.argv;
const quotaError = "OpenCode Go usage limit reached. Try again after it resets.";
const unavailableError = "The OpenCode Go model is unavailable. Try again later.";

function isQuotaError(status, detail) {
  return Number(status) === 429 || /quota|rate.limit|usage.limit|too many requests/i.test(detail);
}

function describeError(error, method) {
  const detail = [error.message, error.data?.errorName, error.data?.message].join(" ");
  if (isQuotaError(error.data?.status, detail)) {
    return quotaError;
  }
  if ([401, 403].includes(Number(error.data?.status)) || /auth.required|entitlement|api.key/i.test(detail)) {
    return "OpenCode Go rejected this connection. Check your subscription and reconnect in Settings.";
  }
  if (method === "session/set_config_option" || method === "session/prompt") {
    return unavailableError;
  }
  if (method === "session/resume" || method === "session/load") {
    return "OpenCode could not resume the saved session.";
  }
  return "OpenCode could not start an ACP session.";
}

try {
  await runAcp({
    name: "OpenCode",
    binary: join(directory, "opencode"),
    args: ["acp"],
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_CACHE_HOME: join(home, ".cache"),
      LANG: process.env.LANG,
      PATH: process.env.PATH,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      CLOUD_WORKER_OPENCODE_TOKEN: process.env.CLOUD_WORKER_OPENCODE_TOKEN,
    },
    sessionPath: join(directory, "session-id"),
    prompt: readFileSync(promptPath, "utf8"),
    continued: continued === "true",
    promptTimeoutMs: 180_000,
    sessionUpdateError: (update) => {
      if (update?.sessionUpdate !== "session_info_update") return;
      const retry = update._meta?.["opencode/retry"];
      if (!retry?.error) return;
      if (isQuotaError(retry.error.status, [retry.error.type, retry.error.message].join(" "))) return quotaError;
      if (retry.attempt >= 3) return unavailableError;
    },
    configureSession: async (request, sessionId) => {
      const result = await request("session/set_config_option", { sessionId, configId: "model", value: model });
      if (!result?.configOptions?.some((option) => option.id === "model" && option.currentValue === model)) {
        throw new Error(unavailableError);
      }
    },
    describeError,
  });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "OpenCode failed."}\n`);
  process.exitCode = 1;
}
