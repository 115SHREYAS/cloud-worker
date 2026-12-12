import { z } from "zod";
import { OpenCodeModelSchema, type ModelOption } from "@cloud-worker/shared";

export type FetchProviderModels = (url: string, init: RequestInit) => Promise<Response>;

const consoleProvider = z.object({ models: z.record(z.string(), z.unknown()) });
const consoleCatalog = z.object({
  opencode: consoleProvider.optional(),
  "opencode-go": consoleProvider.optional(),
});
const chatModel = z.object({
  type: z.literal("chat"),
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  capabilities: z.object({ tools: z.object({ supported: z.literal(true) }) }),
});

function openCodeModels(data: unknown): ModelOption[] {
  const catalog = consoleCatalog.parse(data);
  const models: ModelOption[] = [];
  // Prefer the included Go allowance where available. Never silently
  // substitute the credit-billed version of a selected Go model.
  for (const route of ["opencode-go", "opencode"] as const) {
    for (const item of Object.values(catalog[route]?.models ?? {})) {
      const parsed = chatModel.safeParse(item);
      if (!parsed.success || parsed.data.id.endsWith("-free")) continue;
      const model = parsed.data;
      const id = `${route}/${model.id}`;
      if (!OpenCodeModelSchema.safeParse(id).success) continue;
      models.push({
        id, provider: "opencode", name: model.name,
        description: model.description ?? model.name,
        requiresApiKey: true, supportsReasoning: false,
        badge: route === "opencode-go" ? "Go" : "Pay as you go",
      });
    }
  }
  return models;
}

type ModelResult = { models: ModelOption[] } | { error: string; status: number };

// Verify model access without starting a billable conversation. Never relay
// upstream error bodies or headers to the browser.
export async function providerModels(
  provider: "claude" | "opencode",
  key: string,
  fetchModels: FetchProviderModels = fetch,
  orgId?: string,
): Promise<ModelResult> {
  const openCode = provider === "opencode";
  const name = openCode ? "OpenCode" : "Claude";
  try {
    const response = await fetchModels(
      openCode ? "https://opencode.ai/console/api/v1/models" : "https://api.anthropic.com/v1/models?limit=100",
      {
        headers: openCode
          ? { Authorization: `Bearer ${key}`, ...(orgId && { "x-org-id": orgId }) }
          : { "x-api-key": key, "anthropic-version": "2023-06-01" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (response.status === 401 || response.status === 403) {
      return { error: `${name} denied access. Reconnect in Settings → Provider and check your model permissions.`, status: 400 };
    }
    if (!response.ok) throw new Error("Model list unavailable");
    const body: unknown = await response.json();
    const models = openCode ? openCodeModels(body) : claudeModels(body);
    if (!models.length) return { error: `No supported coding models are available for this ${name} account.`, status: 400 };
    return { models };
  } catch {
    return { error: `Could not load ${name} models. Try again shortly.`, status: 502 };
  }
}

const claudeCatalog = z.object({
  data: z.array(z.object({
    id: z.string(),
    display_name: z.string(),
    capabilities: z.object({
      effort: z.object({ supported: z.boolean() }).nullish(),
    }).nullish(),
  })),
});

function claudeModels(data: unknown): ModelOption[] {
  return claudeCatalog.parse(data).data
    .filter(({ id }) => /^claude-[a-z0-9.-]+$/.test(id))
    .map(({ id, display_name, capabilities }) => ({
      id, name: display_name, description: display_name, provider: "claude",
      requiresApiKey: true, supportsReasoning: capabilities?.effort?.supported ?? false,
      defaultEffort: "medium",
    }));
}
