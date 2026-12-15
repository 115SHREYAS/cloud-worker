import type postgres from "postgres";

/**
 * Advisory lock ID used to serialize startup DDL across concurrent server
 * instances so `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`
 * never race on PostgreSQL catalog entries.
 */
const SCHEMA_LOCK_ID = 742819401;

/**
 * Idempotent DDL statements that bring any existing or empty PostgreSQL
 * database up to date with `src/db/schema.ts`.
 *
 * Kept additive (`CREATE TABLE IF NOT EXISTS` + `ADD COLUMN IF NOT EXISTS`)
 * so deployments starting `bun index.ts` without a manual `drizzle-kit push`
 * never fail with missing-column/table errors.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "users" (
    "id" text PRIMARY KEY NOT NULL,
    "github_id" integer NOT NULL UNIQUE,
    "username" text NOT NULL,
    "email" text NOT NULL,
    "avatar_url" text NOT NULL,
    "default_model" text DEFAULT 'codex' NOT NULL,
    "default_auth_mode" text DEFAULT 'subscription' NOT NULL,
    "onboarding_completed" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "skill_libraries" (
    "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "revision" text NOT NULL,
    "payload" jsonb NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "push_subscriptions" (
    "endpoint" text PRIMARY KEY NOT NULL,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "revision" text NOT NULL,
    "keys" jsonb NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "push_subscriptions_user_id_idx" ON "push_subscriptions" ("user_id")`,

  `CREATE TABLE IF NOT EXISTS "mcp_libraries" (
    "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "revision" text NOT NULL,
    "payload" jsonb NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "github_installations" (
    "id" text PRIMARY KEY NOT NULL,
    "installation_id" integer NOT NULL UNIQUE,
    "account_login" text NOT NULL,
    "account_type" text NOT NULL,
    "repository_selection" text NOT NULL,
    "app_slug" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "tasks" (
    "id" text PRIMARY KEY NOT NULL,
    "user_id" text REFERENCES "users"("id") ON DELETE CASCADE,
    "status" text DEFAULT 'pending' NOT NULL,
    "repo_owner" text NOT NULL,
    "repo_name" text NOT NULL,
    "repo_branch" text DEFAULT 'main' NOT NULL,
    "repo_base_commit" text,
    "repo_installation_id" integer,
    "prompt" text NOT NULL,
    "model" text DEFAULT 'codex' NOT NULL,
    "reasoning_effort" text,
    "skill_revision" text,
    "mcp_servers" jsonb,
    "working_branch" text NOT NULL,
    "current_turn" integer,
    "queued_prompt" text,
    "warm_expires_at" timestamp with time zone,
    "sandbox_id" text,
    "pull_request_url" text,
    "review" jsonb,
    "resumed_at" bigint,
    "error" text,
    "diff" text,
    "token_input_tokens" integer,
    "token_output_tokens" integer,
    "token_total_tokens" integer,
    "token_estimated_cost_usd" real,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    "completed_at" timestamp with time zone
  )`,

  `CREATE TABLE IF NOT EXISTS "task_logs" (
    "id" text PRIMARY KEY NOT NULL,
    "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
    "event_type" text NOT NULL,
    "payload" jsonb NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "auth_sessions" (
    "id" text PRIMARY KEY NOT NULL,
    "user_id" text DEFAULT 'default' NOT NULL,
    "provider" text NOT NULL,
    "auth_mode" text DEFAULT 'subscription' NOT NULL,
    "auth_json" text NOT NULL,
    "iv" text,
    "tag" text,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS "user_github_installations" (
    "id" text PRIMARY KEY NOT NULL,
    "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
    "installation_id" integer NOT NULL REFERENCES "github_installations"("installation_id") ON DELETE CASCADE,
    "linked_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,

  // Backfill columns that may be missing on databases created from earlier schema revisions.
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "github_id" integer NOT NULL UNIQUE`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "username" text NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "email" text NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "avatar_url" text NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "default_model" text DEFAULT 'codex' NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "default_auth_mode" text DEFAULT 'subscription' NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "onboarding_completed" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,
  `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,

  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "installation_id" integer NOT NULL UNIQUE`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "account_login" text NOT NULL`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "account_type" text NOT NULL`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "repository_selection" text NOT NULL`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "app_slug" text`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,
  `ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,

  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "user_id" text REFERENCES "users"("id") ON DELETE CASCADE`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending' NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "repo_owner" text NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "repo_name" text NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "repo_branch" text DEFAULT 'main' NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "repo_base_commit" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "repo_installation_id" integer`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "prompt" text NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "model" text DEFAULT 'codex' NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "reasoning_effort" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "skill_revision" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "mcp_servers" jsonb`,
  `ALTER TABLE "mcp_libraries" ADD COLUMN IF NOT EXISTS "revision" text NOT NULL`,
  `ALTER TABLE "mcp_libraries" ADD COLUMN IF NOT EXISTS "payload" jsonb NOT NULL`,
  `ALTER TABLE "skill_libraries" ADD COLUMN IF NOT EXISTS "revision" text NOT NULL`,
  `ALTER TABLE "skill_libraries" ADD COLUMN IF NOT EXISTS "payload" jsonb NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "working_branch" text NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "current_turn" integer`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "queued_prompt" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "warm_expires_at" timestamp with time zone`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "sandbox_id" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "pull_request_url" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "review" jsonb`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "resumed_at" bigint`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "error" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "diff" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "token_input_tokens" integer`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "token_output_tokens" integer`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "token_total_tokens" integer`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "token_estimated_cost_usd" real`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "completed_at" timestamp with time zone`,

  `ALTER TABLE "task_logs" ADD COLUMN IF NOT EXISTS "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE`,
  `ALTER TABLE "task_logs" ADD COLUMN IF NOT EXISTS "event_type" text NOT NULL`,
  `ALTER TABLE "task_logs" ADD COLUMN IF NOT EXISTS "payload" jsonb NOT NULL`,
  `ALTER TABLE "task_logs" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL`,

  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "user_id" text DEFAULT 'default' NOT NULL`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "provider" text NOT NULL`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "auth_mode" text DEFAULT 'subscription' NOT NULL`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "auth_json" text NOT NULL`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "iv" text`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "tag" text`,
  `ALTER TABLE "auth_sessions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL`,

  `ALTER TABLE "user_github_installations" ADD COLUMN IF NOT EXISTS "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE`,
  `ALTER TABLE "user_github_installations" ADD COLUMN IF NOT EXISTS "installation_id" integer NOT NULL REFERENCES "github_installations"("installation_id") ON DELETE CASCADE`,
  `ALTER TABLE "user_github_installations" ADD COLUMN IF NOT EXISTS "linked_at" timestamp with time zone DEFAULT now() NOT NULL`,
];

/**
 * Ensures all tables and columns defined in `schema.ts` exist in PostgreSQL.
 */
export async function ensureDatabaseSchema(client: postgres.Sql): Promise<void> {
  await client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL client_min_messages = warning");
    await tx.unsafe(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK_ID})`);
    for (const statement of SCHEMA_STATEMENTS) {
      await tx.unsafe(statement);
    }
  });
}
