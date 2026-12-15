import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ProviderAuthFlow } from "@cloud-worker/shared";
import type { TaskRepository } from "../db/repository.ts";
import { providerModels, type FetchProviderModels } from "./provider-models.ts";

// OpenCode Console device grant, using Cloud Worker's own public client ID.
// https://github.com/anomalyco/opencode-console-cli/blob/6d46d3bdae6f854548bc8b1f48d381144099a94e/src/console-client.ts
const origin = "https://opencode.ai";
const device = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri_complete: z.string(),
  expires_in: z.number().positive(),
  interval: z.number().positive(),
});
const token = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  org_id: z.string().nullish(),
});
const session = z.object({
  access: z.string().min(1),
  refresh: z.string().min(1),
  expiresAt: z.number(),
  orgId: z.string().optional(),
});
type Session = z.infer<typeof session>;
export type OpenCodeAccess = Pick<Session, "access" | "orgId">;

function issued(value: z.infer<typeof token>, previousOrg?: string): Session {
  return {
    access: value.access_token, refresh: value.refresh_token,
    expiresAt: Date.now() + value.expires_in * 1000, orgId: value.org_id ?? previousOrg,
  };
}

export function parseOpenCodeSession(json: string): Session | null {
  try {
    return session.parse(JSON.parse(json));
  } catch {
    return null;
  }
}

async function exchange(
  path: "code" | "token",
  body: Record<string, string | boolean>,
  request: FetchProviderModels,
  signal: AbortSignal,
): Promise<unknown> {
  const res = await request(`${origin}/console/auth/device/${path}`, {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_id: "cloud-worker", ...body }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  if (!res.ok && res.status !== 400) throw new Error("OpenCode sign-in unavailable.");
  return res.json();
}

export async function signInOpenCode(
  repo: TaskRepository, flow: ProviderAuthFlow, signal: AbortSignal, request: FetchProviderModels = fetch,
) {
  const grant = device.parse(await exchange("code", { supports_org_scope: true }, request, signal));
  signal.throwIfAborted();
  const url = new URL(grant.verification_uri_complete, `${origin}/console/`);
  if (url.origin !== origin || url.username || url.password) throw new Error("Unexpected approval site.");
  flow.expiresAt = Math.min(flow.expiresAt, Date.now() + grant.expires_in * 1000);
  flow.phase = "waiting_for_user";
  flow.authorizationUrl = url.href;
  flow.userCode = grant.user_code;
  flow.message = "Approve Cloud Worker and select your OpenCode Go workspace.";
  let interval = Math.max(1000, grant.interval * 1000);
  while (Date.now() < flow.expiresAt) {
    await delay(interval, undefined, { signal, ref: false });
    if (Date.now() >= flow.expiresAt) break;
    const result = await exchange("token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: grant.device_code,
    }, request, signal);
    const error = z.object({ error: z.string() }).safeParse(result).data?.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5000;
      continue;
    }
    signal.throwIfAborted();
    if (error) {
      flow.phase = "failed";
      flow.error = error === "access_denied" ? "OpenCode sign-in was declined." : "OpenCode sign-in expired. Try again.";
      return;
    }
    const auth = issued(token.parse(result));
    flow.phase = "verifying";
    const catalog = await providerModels("opencode", auth.access, request, auth.orgId);
    signal.throwIfAborted();
    if ("error" in catalog || !catalog.models.some((m) => m.id.startsWith("opencode-go/"))) {
      flow.phase = "failed";
      flow.error = "error" in catalog ? catalog.error : "No Go models found. Choose a workspace with an active OpenCode Go subscription.";
      return;
    }
    if (Date.now() >= flow.expiresAt) break;
    await repo.saveAuthSession("opencode", JSON.stringify(auth), flow.userId, "subscription");
    await repo.updateUser(flow.userId, { defaultModel: "opencode", defaultAuthMode: "subscription" });
    flow.phase = "succeeded";
    flow.message = "OpenCode Go subscription connected.";
    return;
  }
  flow.phase = "failed";
  flow.error = "OpenCode sign-in expired. Try again.";
}

// Refresh tokens are single-use. Model discovery and running tasks can
// request the same user's token concurrently.
const refreshing = new WeakMap<TaskRepository, Map<string, Promise<OpenCodeAccess>>>();
export async function openCodeAccess(repo: TaskRepository, userId: string, request: FetchProviderModels = fetch) {
  const pending = refreshing.get(repo) ?? new Map<string, Promise<OpenCodeAccess>>();
  refreshing.set(repo, pending);
  const existing = pending.get(userId);
  if (existing) return existing;
  const operation = resolveAccess(repo, userId, request).finally(() => pending.delete(userId));
  pending.set(userId, operation);
  return operation;
}

async function resolveAccess(repo: TaskRepository, userId: string, request: FetchProviderModels): Promise<OpenCodeAccess> {
  const record = await repo.getAuthSessionRecord("opencode", userId);
  const current = record?.authMode === "subscription" && parseOpenCodeSession(record.authJson);
  if (!current) throw new Error("Sign in to OpenCode Go again.");
  if (current.expiresAt > Date.now() + 90_000) return { access: current.access, orgId: current.orgId };
  try {
    const result = await exchange("token", { grant_type: "refresh_token", refresh_token: current.refresh }, request, AbortSignal.timeout(12_000));
    const next = issued(token.parse(result), current.orgId);
    if (await repo.getAuthSession("opencode", userId) !== record.authJson) throw new Error("Connection changed");
    await repo.saveAuthSession("opencode", JSON.stringify(next), userId, "subscription");
    return { access: next.access, orgId: next.orgId };
  } catch {
    throw new Error("Could not refresh OpenCode Go. Sign in again in Settings → Provider.");
  }
}
