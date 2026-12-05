import { z } from "zod";
import path from "node:path";
import fs from "node:fs";

function loadEnvFiles() {
  const candidateDirs = [
    process.cwd(),
    path.resolve(process.cwd(), ".."),
    path.resolve(process.cwd(), "../.."),
    import.meta.dir,
    path.resolve(import.meta.dir, ".."),
    path.resolve(import.meta.dir, "../.."),
    path.resolve(import.meta.dir, "../../.."),
  ];

  for (const dir of candidateDirs) {
    const envFile = path.join(dir, ".env");
    if (fs.existsSync(envFile)) {
      try {
        if (typeof process.loadEnvFile === "function") {
          process.loadEnvFile(envFile);
        }
      } catch {
        // Continue searching
      }
    }
  }
}

loadEnvFiles();

export const EnvironmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  E2B_API_KEY: z.string().optional(),
  ENABLE_OPENCODE_SAMPLE: z.stringbool().default(false),
  OPENCODE_E2B_TEMPLATE: z.string().trim().min(1).optional(),
  GITHUB_APP_ID: z.coerce.number().int().positive().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  APP_URL: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  ENCRYPTION_KEY: z.string().optional(),
  CODEX_AUTH_JSON: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  CLAUDE_PROXY_URL: z.string().url().refine(
    (value) => URL.parse(value)?.protocol === "https:",
    "Claude proxy URL must use HTTPS",
  ).optional(),
  MAX_TASK_DURATION_MS: z.coerce.number().int().positive().default(900_000), // 15 minutes
  MAX_TOOL_ITERATIONS: z.coerce.number().int().positive().default(50),
});

export type ServerEnvironment = z.infer<typeof EnvironmentSchema>;

export function loadConfig(env = process.env): ServerEnvironment {
  const result = EnvironmentSchema.safeParse(env);
  if (!result.success) {
    console.error("[config] Invalid environment configuration:", result.error.format());
    throw new Error(`Environment validation failed: ${result.error.message}`);
  }

  if (result.data.ENABLE_OPENCODE_SAMPLE && !result.data.OPENCODE_E2B_TEMPLATE) {
    throw new Error("ENABLE_OPENCODE_SAMPLE requires OPENCODE_E2B_TEMPLATE with at least 1 GiB of RAM.");
  }

  const config = result.data;

  const sampleSecrets = [
    "cloud-worker-session-secret-change-in-prod",
    "cloud-worker-local-dev-secret-key-32bytes",
    "change-this-to-a-secure-random-string-at-least-32-chars",
    "change-this-to-a-secure-encryption-key-for-credentials",
    "your_webhook_secret_here",
  ];
  for (const key of ["SESSION_SECRET", "ENCRYPTION_KEY", "GITHUB_WEBHOOK_SECRET"] as const) {
    if (config[key] && sampleSecrets.includes(config[key])) {
      throw new Error(`Replace the public example value for ${key} before starting the server`);
    }
  }

  // Production security validations
  if (config.NODE_ENV === "production") {
    if (!config.E2B_API_KEY) {
      console.warn("[config] WARNING: E2B_API_KEY is not set in production. Sandbox provisioning will fail.");
    }
    if (!config.DATABASE_URL) {
      console.warn("[config] WARNING: DATABASE_URL is not set in production. Using ephemeral in-memory storage.");
    }

    // Fail closed rather than silently running on the built-in development secrets:
    // a public fallback session secret lets anyone forge logins, and a public
    // fallback encryption key makes every stored credential decryptable after a
    // database breach.
    const invalidSecrets: string[] = [];
    if (!config.SESSION_SECRET || config.SESSION_SECRET.length < 32) {
      invalidSecrets.push("SESSION_SECRET (min 32 chars)");
    }
    if (!config.ENCRYPTION_KEY || config.ENCRYPTION_KEY.length < 32) {
      invalidSecrets.push("ENCRYPTION_KEY (min 32 chars)");
    }
    if (!config.GITHUB_WEBHOOK_SECRET) {
      invalidSecrets.push("GITHUB_WEBHOOK_SECRET");
    }
    if (invalidSecrets.length > 0) {
      throw new Error(
        `Refusing to start in production: set ${invalidSecrets.join(" and ")}. ` +
          `Generate each with: openssl rand -hex 32`,
      );
    }
  }

  if (config.DATABASE_URL && (!config.ENCRYPTION_KEY || config.ENCRYPTION_KEY.length < 32)) {
    throw new Error("ENCRYPTION_KEY (min 32 chars) is required for persistent credential storage");
  }

  return config;
}
