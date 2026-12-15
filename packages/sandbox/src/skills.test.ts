import { expect, test } from "bun:test";
import { SkillBundleSchema } from "@cloud-worker/shared";
import { installSkills } from "./skills";

const skill = SkillBundleSchema.parse({
  enabled: true,
  files: [
    { path: "SKILL.md", data: btoa("---\nname: review\ndescription: Check diffs\n---\nRead the patch.") },
    { path: "assets/report.bin", data: "AP8=" },
    { path: "scripts/check.sh", data: btoa("#!/bin/sh\nexit 0") },
  ],
});

test("installs enabled bundles outside git with binary assets and script permissions", async () => {
  for (const provider of ["codex", "claude"] as const) {
    const commands: string[] = [];
    const uploaded: { path: string; data: ArrayBuffer }[] = [];
    const vm: Parameters<typeof installSkills>[0] = {
      exec: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 0 };
      },
      writeFiles: async (files) => { uploaded.push(...files); },
    };
    const disabled = { ...skill, enabled: false };
    expect(await installSkills(vm, provider, [disabled])).toBe(0);
    expect(commands).toHaveLength(0);
    expect(await installSkills(vm, provider, [skill, disabled])).toBe(1);
    expect(uploaded.map((file) => file.path)).toEqual(
      skill.files.map((file) => `/home/user/.${provider}/skills/review/${file.path}`),
    );
    expect(new Uint8Array(uploaded[1].data)).toEqual(new Uint8Array([0, 255]));
    expect(commands.join(" ")).toContain("chmod u+x");
    expect(commands.join(" ")).not.toContain("/workspace");
  }
});
