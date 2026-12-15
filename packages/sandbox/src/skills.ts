import type { SkillBundle } from "@cloud-worker/shared";
import type { SandboxManager } from "./sandbox";

/** Install once on a fresh VM. The harness handles discovery and on-demand reads. */
export async function installSkills(
  vm: Pick<SandboxManager, "writeFiles" | "exec">,
  provider: "codex" | "claude",
  skills: SkillBundle[],
) {
  const enabled = skills.filter((skill) => skill.enabled);
  if (!enabled.length) return 0;
  const home = provider === "codex" ? "/home/user/.codex" : "/home/user/.claude";
  const root = home + "/skills";
  const files = enabled.flatMap((skill) => skill.files.map(({ path, data }) => ({
    path: root + "/" + skill.name + "/" + path,
    data: Uint8Array.from(Buffer.from(data, "base64")).buffer,
  })));
  // Refuse to follow a pre-existing link or merge with a pre-populated folder.
  const setup = await vm.exec(`test ! -L ${home} && mkdir -p ${home} && mkdir -m 700 ${root}`, { cwd: "/home/user" });
  if (setup.exitCode !== 0) throw new Error("Could not prepare a fresh skill directory.");
  try {
    await vm.writeFiles(files);
  } catch {
    throw new Error("Could not upload personal skills to the sandbox.");
  }
  // Browser directory imports carry no POSIX mode bits.
  const modes = await vm.exec(`find ${root} -type f -path '*/scripts/*' -exec chmod u+x {} +`, { cwd: "/home/user" });
  if (modes.exitCode !== 0) throw new Error("Could not set skill script permissions.");
  return enabled.length;
}
