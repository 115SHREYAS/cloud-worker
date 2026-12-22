import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReasoningEffortSchema, resolveTaskProvider, type ModelOption } from "@cloud-worker/shared";
import { z } from "zod";

const tokens = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1),
  account_id: z.string().min(1),
});

const model = z.object({
  slug: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  visibility: z.literal("list"),
  display_name: z.string().nullish(),
  description: z.string().nullish(),
  default_reasoning_level: z.string().nullish(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })).nullish(),
});

function visibleModels(data: unknown): ModelOption[] {
  const result = new Map<string, ModelOption>();
  for (const entry of z.object({ models: z.array(z.unknown()) }).parse(data).models) {
    const parsed = model.safeParse(entry);
    if (!parsed.success) continue;
    const { slug, display_name, description, supported_reasoning_levels, default_reasoning_level } = parsed.data;
    if (slug === "codex" || resolveTaskProvider(slug) !== "codex") continue;
    const efforts = (supported_reasoning_levels ?? []).flatMap(({ effort }) => {
      const value = ReasoningEffortSchema.safeParse(effort);
      return value.success ? [value.data] : [];
    });
    result.set(slug, {
      id: slug, name: display_name || slug, provider: "codex",
      description: description || display_name || slug,
      supportsReasoning: efforts.length > 0, supportedEfforts: efforts,
      defaultEffort: efforts.find(e => e === default_reasoning_level) ?? efforts[0],
    });
  }
  return [...result.values()];
}

async function refreshCatalog(home: string) {
  const windows = process.platform === "win32";
  const child = spawn(windows ? "codex.cmd" : "codex", ["debug", "models"], {
    cwd: home, shell: windows, windowsHide: true, stdio: "ignore", timeout: 10_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, CODEX_HOME: home, TEMP: home, TMP: home,
    },
  });
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error("Codex discovery failed");
}

async function discover(authJson: string, refresh: typeof refreshCatalog) {
  const session = tokens.parse(JSON.parse(authJson).tokens);
  const home = await mkdtemp(join(tmpdir(), "codex_models-"));
  try {
    // Discovery must never rotate the worker's refresh token or inherit host credentials.
    await writeFile(join(home, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt", tokens: { ...session, refresh_token: "" }, last_refresh: new Date().toISOString(),
    }), { mode: 0o600 });
    await refresh(home);
    // stdout can contain the CLI's bundled defaults after a failed fetch. Only a
    // successful remote refresh writes this file into the new, empty CODEX_HOME.
    return visibleModels(JSON.parse(await readFile(join(home, "models_cache.json"), "utf8")));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export function createCodexCatalog(refresh = refreshCatalog) {
  const cache = new Map<string, { key: string; models: Promise<ModelOption[] | null> }>();
  return (userId: string, record: { authJson: string; updatedAt: string }) => {
    const key = createHash("sha256").update(record.authJson).update(record.updatedAt).digest("hex");
    const existing = cache.get(userId);
    if (existing?.key === key) return existing.models;

    const models = discover(record.authJson, refresh).catch(() => null);
    cache.set(userId, { key, models });
    void models.then(result => {
      setTimeout(() => {
        if (cache.get(userId)?.models === models) cache.delete(userId);
      }, result ? 5 * 60_000 : 10_000).unref();
    });
    return models;
  };
}
