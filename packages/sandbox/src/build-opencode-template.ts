import { Template, defaultBuildLogger } from "e2b";

// Run from the workspace root with E2B_API_KEY configured.
const name = "cloud-worker-opencode-sample";
const result = await Template.build(Template().fromTemplate("base"), name, {
  cpuCount: 2,
  memoryMB: 1024,
  onBuildLogs: defaultBuildLogger(),
});
console.log(`OPENCODE_E2B_TEMPLATE=${result.templateId}`);
