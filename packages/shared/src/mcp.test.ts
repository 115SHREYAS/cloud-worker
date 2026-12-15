import { expect, test } from "bun:test";
import { CreateTaskInputSchema, McpChangeSchema, McpLibrarySchema, McpUrlSchema } from "./index";

const server = { name: "docs", url: "https://docs.example.com/mcp", auth: "bearer", secret: "private" };
test("MCP discovery accepts remote settings only and requires explicit tools on save", () => {
  const draft = { ...server, revision: null, action: "test" };
  expect(McpChangeSchema.safeParse(draft).success).toBe(true);
  expect(McpChangeSchema.safeParse({ ...draft, command: "node" }).success).toBe(false);
  for (const allowedTools of [[], ["*"], ["read", "read"]]) {
    expect(McpChangeSchema.safeParse({ ...draft, action: "save", enabled: true, allowedTools }).success).toBe(false);
  }
  for (const url of ["http://example.com", "https://user@example.com", "https://example.com?token=x", "https://localhost", "https://example.com:9000"]) {
    expect(McpUrlSchema.safeParse(url).success).toBe(false);
  }
});
test("public MCP responses strip secrets and task selections distinguish defaults from no access", () => {
  const grant = { id: crypto.randomUUID(), version: crypto.randomUUID() };
  const servers = [{ ...server, ...grant, enabled: true, allowedTools: ["read"] }];
  expect(JSON.stringify(McpLibrarySchema.parse({ revision: null, servers }))).not.toContain("private");
  const input = { repo: { owner: "demo", repo: "repo" }, prompt: "hello" };
  expect(CreateTaskInputSchema.parse(input).mcpServers).toBeUndefined();
  expect(CreateTaskInputSchema.parse({ ...input, mcpServers: [] }).mcpServers).toEqual([]);
  expect(CreateTaskInputSchema.parse({ ...input, mcpServers: servers }).mcpServers).toEqual([grant]);
  expect(CreateTaskInputSchema.safeParse({ ...input, mcpServers: [grant, grant] }).success).toBe(false);
});
