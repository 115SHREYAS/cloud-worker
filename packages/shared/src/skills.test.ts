import { expect, test } from "bun:test";
import { SkillBundleSchema, SkillLibrarySchema, SkillPathSchema, SKILL_FILE_BYTES } from "./skills";

const file = (path: string, text: string) => ({ path, data: Buffer.from(text).toString("base64") });
const manifest = file("SKILL.md", "---\r\nname: review-code\r\ndescription: >\r\n  Review changes\r\n  for mistakes.\r\n---\r\nRead references/guide.md");
const skill = { enabled: true, files: [manifest, file("references/guide.md", "✓")] };

test("derives metadata from the manifest and preserves original file bytes", () => {
  expect(SkillBundleSchema.parse({ ...skill, name: "../../other" })).toEqual({
    ...skill, name: "review-code", description: "Review changes for mistakes.",
  });
});

test("rejects traversal, plugin configuration, credentials and nested skills", () => {
  for (const path of ["../x", "/x", "x//y", "x/../y", "x\\y", "x\0", ".env", ".claude-plugin/plugin.json",
    "scripts/auth.json", "private.key", "other/SKILL.md"]) {
    expect(SkillPathSchema.safeParse(path).success).toBe(false);
  }
});

test("rejects duplicate skills, file collisions, invalid metadata and excessive files", () => {
  expect(SkillLibrarySchema.safeParse([skill, skill]).success).toBe(false);
  for (const files of [[manifest, manifest], [manifest, file("SKILL.md/x", "")],
    [file("SKILL.md", "---\nname: ../../evil\ndescription: Test\n---\nHi")],
    [file("SKILL.md", "No frontmatter")], [manifest, file("big", "a".repeat(SKILL_FILE_BYTES + 1))]]) {
    expect(SkillBundleSchema.safeParse({ enabled: true, files }).success).toBe(false);
  }
});
