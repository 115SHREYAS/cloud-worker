import { GROK_BUILD_MODELS, type ModelOption, type ProviderAuthFlow } from "@cloud-worker/shared";
import type { SDKModel, SdkLoginOptions, SdkLoginResult } from "@cursor/sdk";
import { z } from "zod";
import type { TaskRepository } from "../db/repository.ts";

export interface GrokBuildClient {
  auth: { login(options: SdkLoginOptions): Promise<SdkLoginResult> };
  models: { list(options: { apiKey: string }): Promise<SDKModel[]> };
}

// Import the SDK only on Grok requests. The control plane uses account APIs only.
const sdk: GrokBuildClient = {
  auth: { login: async (options) => (await import("@cursor/sdk")).Cursor.auth.login(options) },
  models: { list: async (options) => (await import("@cursor/sdk")).Cursor.models.list(options) },
};

const session = z.object({
  apiKey: z.string().trim().min(1),
  apiKeyExpiresAtMs: z.number().int().positive(),
}).refine((key) => key.apiKeyExpiresAtMs > Date.now());

export function parseGrokBuildSession(authJson: string): z.infer<typeof session> | null {
  try {
    return session.parse(JSON.parse(authJson));
  } catch {
    return null;
  }
}

export async function grokBuildModels(
  apiKey: string, client: GrokBuildClient = sdk, signal?: AbortSignal,
): Promise<ModelOption[]> {
  if (!apiKey.trim()) throw new Error("Sign in to Grok Build in Settings.");
  // Cursor.models.list has no signal option. Bound the caller's wait and
  // discard late results when a sign-in is cancelled or replaced.
  const timeout = AbortSignal.timeout(12_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(stop.reason);
  stop.addEventListener("abort", cancel, { once: true });
  try {
    const catalog = await Promise.race([client.models.list({ apiKey }), aborted.promise]);
    const models: ModelOption[] = [];
    for (const id of GROK_BUILD_MODELS) {
      const model = catalog.find((entry) => entry.id === id);
      if (!model) continue;
      models.push({
        provider: "grok-build", id: `grok-build/${id}`, name: model.displayName,
        description: model.description ?? model.displayName, badge: "Subscription",
        supportsReasoning: false, requiresApiKey: false,
      });
    }
    return models;
  } catch {
    throw new Error("Could not load Grok Build models. Retry or reconnect in Settings.");
  } finally {
    stop.removeEventListener("abort", cancel);
  }
}

// A disconnect must finish after any credential write already in flight.
// Keep the interactive login and network requests outside this queue.
const writes = new Map<string, Promise<void>>();
export async function serializeGrokWrite(userId: string, write: () => Promise<void>) {
  const prior = writes.get(userId) ?? Promise.resolve();
  const current = prior.then(write, write);
  writes.set(userId, current);
  try {
    await current;
  } finally {
    if (writes.get(userId) === current) writes.delete(userId);
  }
}

export async function signInGrokBuild(
  repo: TaskRepository, flow: ProviderAuthFlow, signal: AbortSignal, client: GrokBuildClient = sdk,
) {
  const result = await client.auth.login({
    apiKeyName: "Cloud Worker", openBrowser: false, store: null, signal,
    onLoginUrl(value) {
      signal.throwIfAborted();
      const url = new URL(value);
      if (!["https://cursor.com", "https://grok.com"].includes(url.origin) || url.username || url.password) {
        throw new Error("Unexpected Grok Build sign-in site.");
      }
      flow.phase = "waiting_for_user";
      flow.authorizationUrl = url.href;
      flow.message = "Approve Cloud Worker in Grok Build.";
    },
  });
  signal.throwIfAborted();
  delete flow.authorizationUrl;
  flow.phase = "verifying";
  flow.message = "Checking access to Grok Build models…";
  const auth = session.parse(result);
  const [first] = await grokBuildModels(auth.apiKey, client, signal);
  signal.throwIfAborted();
  if (!first) {
    flow.phase = "failed";
    flow.error = "No supported subscription models are available for this Grok Build account.";
    return;
  }
  await serializeGrokWrite(flow.userId, async () => {
    signal.throwIfAborted();
    if (Date.now() >= flow.expiresAt || Date.now() >= auth.apiKeyExpiresAtMs) {
      flow.phase = "failed";
      flow.error = "Grok Build sign-in expired. Try again.";
      return;
    }
    await repo.saveAuthSession("grok-build", JSON.stringify(auth), flow.userId, "subscription");
    signal.throwIfAborted();
    await repo.updateUser(flow.userId, { defaultModel: first.id, defaultAuthMode: "subscription" });
    signal.throwIfAborted();
    flow.phase = "succeeded";
    flow.message = "Grok Build connected.";
  });
}
