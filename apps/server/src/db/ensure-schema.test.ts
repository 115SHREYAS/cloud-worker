import { describe, it, expect } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import {
  users,
  skillLibraries,
  mcpLibraries,
  tasks,
  taskLogs,
  authSessions,
  githubInstallations,
  userGithubInstallations,
} from "./schema.ts";
import { SCHEMA_STATEMENTS, ensureDatabaseSchema } from "./ensure-schema.ts";

describe("ensureDatabaseSchema", () => {
  const schemaTables = [
    users,
    skillLibraries,
    mcpLibraries,
    githubInstallations,
    tasks,
    taskLogs,
    authSessions,
    userGithubInstallations,
  ];

  it("covers every table and column defined in Drizzle schema.ts", () => {
    for (const table of schemaTables) {
      const config = getTableConfig(table);
      const createStatement = SCHEMA_STATEMENTS.find((stmt) =>
        stmt.startsWith(`CREATE TABLE IF NOT EXISTS "${config.name}"`),
      );
      expect(createStatement).toBeDefined();

      for (const column of config.columns) {
        expect(createStatement).toContain(`"${column.name}"`);
        if (!column.primary) {
          const alterStatement = SCHEMA_STATEMENTS.find((stmt) =>
            stmt.startsWith(`ALTER TABLE "${config.name}" ADD COLUMN IF NOT EXISTS "${column.name}"`),
          );
          expect(alterStatement).toBeDefined();
        }
      }
    }
  });

  it("acquires an advisory lock and executes all DDL statements inside a transaction", async () => {
    const executed: string[] = [];
    const fakeTx = {
      unsafe: async (sql: string) => {
        executed.push(sql);
        return [];
      },
    };
    const fakeClient = {
      begin: async (cb: (tx: typeof fakeTx) => Promise<void>) => {
        await cb(fakeTx);
      },
    } as unknown as postgres.Sql;

    await ensureDatabaseSchema(fakeClient);

    expect(executed[0]).toBe("SET LOCAL client_min_messages = warning");
    expect(executed[1]).toContain("pg_advisory_xact_lock");
    expect(executed.slice(2)).toEqual([...SCHEMA_STATEMENTS]);
  });
});
