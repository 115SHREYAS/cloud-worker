import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewSkillFolder } from "./skill-import";

function localFile(path: string, data: string) {
  const file = new File([data], path.split("/").at(-1) ?? "");
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}

const manifest = "---\nname: check-tests\ndescription: Review tests\n---\nRead the guide.";

test("reviews a directory locally, ignoring unrelated files and warning about exclusions", async () => {
  const { skills, issues } = await reviewSkillFolder([
    localFile("skills/check/SKILL.md", manifest),
    localFile("skills/check/references/guide.md", "guide"),
    localFile("skills/check/.env", "private"),
    localFile("skills/other/credentials.json", "private"),
    localFile("skills/.system/bundled/SKILL.md", manifest),
    localFile("skills/broken/SKILL.md", "invalid"),
  ]);
  assert.equal(issues.length, 2);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "check-tests");
  assert.deepEqual(skills[0].files.map((file) => file.path), ["SKILL.md", "references/guide.md"]);
});

test("accepts a single skill and rejects conflicting names in a collection", async () => {
  const result = await reviewSkillFolder([localFile("check/SKILL.md", manifest)]);
  assert.equal(result.skills[0].files[0].data, btoa(manifest));
  await assert.rejects(reviewSkillFolder([
    localFile("skills/one/SKILL.md", manifest),
    localFile("skills/two/SKILL.md", manifest),
  ]), /Multiple skills/);
});
