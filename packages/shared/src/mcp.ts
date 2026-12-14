import { z } from "zod";

export const MAX_MCP_SERVERS = 12;
export const MCP_SELECTION_CHANGED = "MCP_SELECTION_CHANGED";
const serverName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "Use a lowercase name starting with a letter, up to 32 characters.");
const toolName = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
export const McpToolNamesSchema = z.array(toolName).min(1).max(256)
  .refine((names) => new Set(names).size === names.length, "Select each tool once.");

export const McpUrlSchema = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      !/[?#\\\s]/.test(value) && url.hostname.includes(".") && !url.hostname.endsWith(".");
  } catch {
    return false;
  }
}, "Enter an HTTPS endpoint without credentials, a custom port, query, or fragment.");

export const McpAuthSchema = z.enum(["none", "bearer", "x-api-key", "context7_api_key"]);
export const McpConnectionSchema = z.object({
  name: serverName,
  url: McpUrlSchema,
  auth: McpAuthSchema,
});
export type McpConnection = z.infer<typeof McpConnectionSchema>;

export const McpGrantSchema = z.object({ id: z.uuid(), version: z.uuid() });
export const McpGrantsSchema = z.array(McpGrantSchema).max(MAX_MCP_SERVERS)
  .refine((grants) => new Set(grants.map(({ id }) => id)).size === grants.length);
export type McpGrant = z.infer<typeof McpGrantSchema>;

export const McpServerSchema = McpConnectionSchema.extend({
  ...McpGrantSchema.shape,
  enabled: z.boolean(),
  allowedTools: McpToolNamesSchema,
});
export type McpServer = z.infer<typeof McpServerSchema>;
export const McpLibrarySchema = z.object({
  revision: z.uuid().nullable(),
  servers: z.array(McpServerSchema).max(MAX_MCP_SERVERS),
});
export type McpLibrary = z.infer<typeof McpLibrarySchema>;

export const McpDiscoverySchema = z.object({
  tools: z.array(z.object({ name: toolName, description: z.string().max(512) })).max(256),
});
export type McpDiscovery = z.infer<typeof McpDiscoverySchema>;

const revision = z.uuid().nullable();
const draft = {
  revision,
  id: z.uuid().optional(),
  ...McpConnectionSchema.shape,
  secret: z.string().regex(/^[\x21-\x7e]{1,4096}$/).optional(),
};
export const McpChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("test"), ...draft }),
  z.strictObject({ action: z.literal("save"), ...draft, allowedTools: McpToolNamesSchema, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("toggle"), revision, id: z.uuid(), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("remove"), revision, id: z.uuid() }),
]);
export type McpChange = z.infer<typeof McpChangeSchema>;
