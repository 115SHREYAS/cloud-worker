import { describe, expect, test } from "bun:test";
import type { SdkLoginOptions, SdkLoginResult } from "@cursor/sdk";
import { MemoryTaskRepository } from "../db/repository.ts";
import { grokBuildModels, parseGrokBuildSession, type GrokBuildClient } from "./grok-build.ts";
import { providerAuthRelay } from "./provider-auth-relay.ts";

const url = "https://cursor.com/loginDeepControl?challenge=example";
const key = { apiKey: "test-user-key", apiKeyExpiresAtMs: Date.now() + 60_000 };
const grok = { id: "grok-4.7", displayName: "Grok 4.7" };
const composer = { id: "composer-2.5", displayName: "Composer 2.5" };

async function setup() {
  const repo = new MemoryTaskRepository();
  const owner = crypto.randomUUID();
  await repo.upsertUser({
    id: owner, githubId: 42, username: "user", avatarUrl: "https://example.com", email: "user@example.com",
    defaultModel: "codex", defaultAuthMode: "subscription", onboardingCompleted: true,
  });
  const approval = Promise.withResolvers<SdkLoginResult>();
  const options = Promise.withResolvers<SdkLoginOptions>();
  const client: GrokBuildClient = {
    auth: {
      async login(input) {
        options.resolve(input);
        input.onLoginUrl?.(url);
        return approval.promise;
      },
    },
    models: {
      async list({ apiKey }) {
        if (apiKey !== key.apiKey) throw new Error("Incorrect login credential");
        return [composer, grok, grok, { id: "auto", displayName: "Auto" }, { id: "claude", displayName: "Claude" }];
      },
    },
  };
  const start = () => providerAuthRelay.startLoginFlow(repo, owner, "grok-build", undefined, client);
  return { repo, owner, client, options, approval, start };
}

describe("Grok Build account connection", () => {
  test("uses the SDK login URL and persists only the owner's expiring credential", async () => {
    const { repo, owner, client, approval, options, start } = await setup();
    const flow = await start();
    expect(flow).toMatchObject({ phase: "waiting_for_user", authorizationUrl: url });
    expect(await options.promise).toMatchObject({ store: null, openBrowser: false, apiKeyName: "Cloud Worker" });
    approval.resolve({ ...key, email: "private@example.com" });
    await Bun.sleep(0);
    expect(flow.phase).toBe("succeeded");
    expect(JSON.stringify(flow)).not.toContain(key.apiKey);
    expect(flow.authorizationUrl).toBeUndefined();
    expect(await repo.getAuthSession("grok-build", "other")).toBeNull();
    const saved = await repo.getAuthSessionRecord("grok-build", owner);
    expect(saved?.authMode).toBe("subscription");
    expect(JSON.parse(saved!.authJson)).toEqual(key);
    expect(parseGrokBuildSession(saved!.authJson)).toEqual(key);
    expect(await repo.getUser(owner)).toMatchObject({ defaultModel: "grok-build/grok-4.7", defaultAuthMode: "subscription" });
    const models = await grokBuildModels(key.apiKey, client);
    expect(models.map(({ id }) => id)).toEqual(["grok-build/grok-4.7", "grok-build/composer-2.5"]);
    expect(models[0]).toMatchObject({ name: grok.displayName, provider: "grok-build", supportsReasoning: false });
  });

  test("cancels verification and ignores late SDK catalog results", async () => {
    const { repo, owner, client, approval, options, start } = await setup();
    const catalog = Promise.withResolvers<typeof grok[]>();
    client.models.list = () => catalog.promise;
    const flow = await start();
    approval.resolve(key);
    await Bun.sleep(0);
    expect(flow.phase).toBe("verifying");
    expect(flow.authorizationUrl).toBeUndefined();
    expect(providerAuthRelay.cancelFlow(flow.id)).toBe(true);
    expect((await options.promise).signal?.aborted).toBe(true);
    catalog.resolve([grok]);
    await Bun.sleep(0);
    expect(flow.phase).toBe("cancelled");
    expect(await repo.getAuthSession("grok-build", owner)).toBeNull();
  });

  test("ignores a late login with a superseded flow", async () => {
    const { repo, owner, approval, start } = await setup();
    const flow = await start();
    const next = await start();
    expect(flow.phase).toBe("cancelled");
    expect(flow.authorizationUrl).toBeUndefined();
    providerAuthRelay.cancelFlow(next.id);
    approval.resolve(key);
    await Bun.sleep(0);
    expect(await repo.getAuthSession("grok-build", owner)).toBeNull();
  });

  test("does not replace an existing connection with an ineligible account", async () => {
    const { repo, owner, client, approval, start } = await setup();
    await repo.saveAuthSession("grok-build", "prior", owner, "subscription");
    client.models.list = async () => [{ id: "auto", displayName: "Auto" }];
    const flow = await start();
    approval.resolve(key);
    await Bun.sleep(0);
    expect(flow.phase).toBe("failed");
    expect(await repo.getAuthSession("grok-build", owner)).toBe("prior");
  });

  test("rejects expired or malformed credentials and never forwards SDK errors", async () => {
    for (const record of ["bad JSON", "{}", JSON.stringify({ ...key, apiKey: " " }), JSON.stringify({ ...key, apiKeyExpiresAtMs: Date.now() })]) {
      expect(parseGrokBuildSession(record)).toBeNull();
    }
    const { client, approval, start } = await setup();
    client.models.list = async () => { throw new Error(key.apiKey); };
    const flow = await start();
    approval.resolve(key);
    await Bun.sleep(0);
    expect(flow.phase).toBe("failed");
    expect(JSON.stringify(flow)).not.toContain(key.apiKey);
    expect(flow.authorizationUrl).toBeUndefined();
    await expect(grokBuildModels(key.apiKey, client)).rejects.toThrow("Could not load Grok Build models");
  });

  test("never publishes a login URL outside the provider", async () => {
    const { client, start } = await setup();
    client.auth.login = async ({ onLoginUrl }) => {
      onLoginUrl?.("https://cursor.com@example.com/login");
      return key;
    };
    const flow = await start();
    await Bun.sleep(0);
    expect(flow.phase).toBe("failed");
    expect(flow.authorizationUrl).toBeUndefined();
  });
});
