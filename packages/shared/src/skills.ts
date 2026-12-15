import { parse } from "yaml";
import { z } from "zod";

export const SKILL_LIBRARY_BYTES = 4 * 1024 * 1024;
export const SKILL_LIBRARY_FILES = 256;
export const SKILL_FILE_BYTES = 1024 * 1024;

const nameSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .refine((name) => name !== "synced" && name !== "anthropic-skills");
const metadataSchema = z.object({
  name: nameSchema,
  description: z.string().trim().min(1).max(1024),
});

// These are relative paths inside a single skill, never paths on the host.
export const SkillPathSchema = z.string().min(1).max(240).refine((path) => {
  const parts = path.split("/");
  return parts.length <= 12 && parts.every((part) =>
    /^[a-zA-Z0-9_][a-zA-Z0-9_. +@-]*$/.test(part) &&
    !/^(node_modules|__pycache__|id_rsa|id_ed25519|credentials\.json|auth\.json)$/i.test(part) &&
    !/\.(pem|key|p12|pfx)$/i.test(part)
  ) && (path === "SKILL.md" || !/(^|\/)skill\.md$/i.test(path));
}, "Unsupported or sensitive skill file path");

function decodedSize(data: string) {
  return data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
}

const fileSchema = z.object({
  path: SkillPathSchema,
  data: z.base64().refine((data) => decodedSize(data) <= SKILL_FILE_BYTES, "Each file must be 1 MiB or smaller"),
});

export const SkillBundleSchema = z.object({
  enabled: z.boolean(),
  files: z.array(fileSchema).min(1).max(SKILL_LIBRARY_FILES),
}).transform(({ enabled, files }, ctx) => {
  const paths = new Set(files.map(({ path }) => path));
  if (paths.size !== files.length || files.some(({ path }) => {
    const parts = path.split("/");
    return parts.some((_, i) => i > 0 && paths.has(parts.slice(0, i).join("/")));
  })) {
    ctx.addIssue({ code: "custom", message: "Conflicting skill file paths" });
    return z.NEVER;
  }
  const manifest = files.find((file) => file.path === "SKILL.md");
  try {
    if (manifest) {
      const bytes = Uint8Array.from(atob(manifest.data), (char) => char.charCodeAt(0));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
      const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
      if (header?.[1] && header[1].length <= 16_384 && text.slice(header[0].length).trim()) {
        const metadata = metadataSchema.parse(parse(header[1], { maxAliasCount: 0 }));
        return { ...metadata, enabled, files };
      }
    }
  } catch {
    // Never include the user's uploaded YAML in validation errors or logs.
  }
  ctx.addIssue({ code: "custom", message: "SKILL.md needs a lowercase hyphenated name, description and instructions" });
  return z.NEVER;
});

export type SkillBundle = z.infer<typeof SkillBundleSchema>;

export const SkillLibrarySchema = z.array(SkillBundleSchema).max(64).refine(
  (skills) => new Set(skills.map(({ name }) => name)).size === skills.length,
  "Select only one version of each skill",
).refine((skills) => {
  const files = skills.flatMap((skill) => skill.files);
  return files.length <= SKILL_LIBRARY_FILES &&
    files.reduce((size, file) => size + decodedSize(file.data), 0) <= SKILL_LIBRARY_BYTES;
}, "Your library can hold up to 256 files and 4 MiB total");

const revision = z.uuid().nullable();
export const SkillChangeSchema = z.discriminatedUnion("action", [
  z.object({ revision, action: z.literal("import"), skills: SkillLibrarySchema.min(1) }),
  z.object({ revision, action: z.literal("toggle"), name: nameSchema, enabled: z.boolean() }),
  z.object({ revision, action: z.literal("remove"), name: nameSchema }),
]);
export type SkillChange = z.input<typeof SkillChangeSchema>;

export const SkillListSchema = z.object({
  revision,
  skills: z.array(metadataSchema.extend({ enabled: z.boolean(), fileCount: z.number().int().positive() })),
});
export type SkillList = z.infer<typeof SkillListSchema>;
