import { SkillChangeSchema, SkillLibrarySchema, type SkillBundle, type SkillList } from "@cloud-worker/shared";
import type { TaskRepository } from "./db/repository.ts";
import { decryptCredential, encryptCredential } from "./security/crypto.ts";

// Allow for base64 and paths while also bounding chunked uploads.
const MAX_UPLOAD = 6 * 1024 * 1024;

export async function loadSkills(repo: TaskRepository, userId: string) {
  const row = await repo.getSkillLibrary(userId);
  if (!row) return { revision: null, skills: [] };
  try {
    const skills = SkillLibrarySchema.parse(JSON.parse(decryptCredential(row.payload)));
    return { revision: row.revision, skills };
  } catch {
    throw new Error("Could not read your skill library. Check the server encryption key.");
  }
}

function summary(revision: string | null, skills: SkillBundle[]): SkillList {
  return {
    revision,
    skills: skills.map(({ name, description, enabled, files }) => ({ name, description, enabled, fileCount: files.length })),
  };
}

export async function handleSkills(req: Request, repo: TaskRepository, userId: string, headers: Record<string, string>) {
  const error = (message: string, status = 400) => Response.json({ error: message }, { status, headers });
  const conflict = () => error("Your skills changed in another window. Reopen Skills and try again.", 409);
  if (req.method === "GET") {
    const library = await loadSkills(repo, userId);
    return Response.json(summary(library.revision, library.skills), { headers });
  }
  if (!req.body || !req.headers.get("content-type")?.startsWith("application/json")) {
    return error("Expected a JSON upload");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > MAX_UPLOAD) return error("Upload exceeds 6 MiB", 413);
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return error("Invalid JSON upload");
  }
  const parsed = SkillChangeSchema.safeParse(body);
  if (!parsed.success) return error(parsed.error.issues[0]?.message ?? "Invalid skill upload");
  const change = parsed.data;
  const current = await loadSkills(repo, userId);
  if (current.revision !== change.revision) return conflict();

  const skills = new Map(current.skills.map((skill) => [skill.name, skill]));
  if (change.action === "import") {
    for (const skill of change.skills) skills.set(skill.name, skill);
  } else {
    const existing = skills.get(change.name);
    if (!existing) return error("Skill not found", 404);
    if (change.action === "remove") skills.delete(change.name);
    else existing.enabled = change.enabled;
  }
  const next = SkillLibrarySchema.safeParse([...skills.values()]);
  if (!next.success) return error(next.error.issues[0]?.message ?? "Invalid skill library");
  const revision = crypto.randomUUID();
  const payload = encryptCredential(JSON.stringify(next.data));
  if (!await repo.saveSkillLibrary(userId, current.revision, { revision, payload })) return conflict();
  return Response.json(summary(revision, next.data), { headers });
}
