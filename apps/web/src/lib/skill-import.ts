import {
  SKILL_FILE_BYTES, SKILL_LIBRARY_BYTES, SKILL_LIBRARY_FILES,
  SkillBundleSchema, SkillPathSchema, type SkillBundle,
} from "@cloud-worker/shared";

async function encodeFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

/** Only consider a selected skill or direct children of a selected skills directory. */
export async function reviewSkillFolder(files: File[]) {
  const roots = new Set<string>();
  for (const file of files) {
    const parts = file.webkitRelativePath.split("/");
    if (parts.at(-1) !== "SKILL.md" || parts.length > 3 || parts.length < 2) continue;
    if (parts.length === 3 && parts[1].startsWith(".")) continue;
    const root = parts.slice(0, -1).join("/") + "/";
    if (parts.length === 2) {
      roots.clear();
      roots.add(root);
      break;
    }
    roots.add(root);
  }
  if (!roots.size) throw new Error("Choose a folder with SKILL.md or a directory of skill folders.");
  if (roots.size > 64) throw new Error("Choose up to 64 skill folders at once.");

  const issues: string[] = [];
  const skills: SkillBundle[] = [];
  let total = 0;
  let count = 0;
  for (const root of roots) {
    const group = files.filter((file) => file.webkitRelativePath.startsWith(root));
    const entries = group.map((file) => ({ file, path: file.webkitRelativePath.slice(root.length) }))
      .filter(({ path }) => !path.split("/").some((part) => part.startsWith(".") || part === "node_modules" || part === "__pycache__"));
    if (entries.length < group.length) {
      issues.push(`Excluded ${group.length - entries.length} hidden, dependency or cache files from ${root}`);
    }
    const invalid = entries.find(({ file, path }) =>
      !SkillPathSchema.safeParse(path).success || file.size > SKILL_FILE_BYTES);
    if (invalid) {
      issues.push(`Skipped ${root} because ${invalid.path} is unsupported, sensitive or over 1 MiB.`);
      continue;
    }
    count += entries.length;
    total += entries.reduce((sum, { file }) => sum + file.size, 0);
    if (total > SKILL_LIBRARY_BYTES || count > SKILL_LIBRARY_FILES) {
      throw new Error("Choose a smaller folder. The library holds up to 256 files and 4 MiB.");
    }
    const result = SkillBundleSchema.safeParse({
      enabled: true,
      files: await Promise.all(entries.map(async ({ file, path }) => ({ path, data: await encodeFile(file) }))),
    });
    if (!result.success) {
      issues.push(`Skipped ${root} — ${result.error.issues[0].message}.`);
    } else if (skills.some((skill) => skill.name === result.data.name)) {
      throw new Error(`Multiple skills are named ${result.data.name}. Choose one folder at a time.`);
    } else {
      skills.push(result.data);
    }
  }
  return { skills, issues };
}
