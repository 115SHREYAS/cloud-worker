import type { StreamEvent } from "@cloud-worker/shared";

// SDK runners consume their protocol on stdout and emit commands separately.
// Claude labels even file-read results "bash", so trust the originating call.
export function createSandboxOutput() {
  const commands = new Set<string>();
  let hasRawOutput = false;

  return (event: StreamEvent): string => {
    switch (event.type) {
      case "turn_start":
        commands.clear();
        hasRawOutput = false;
        return "";
      case "stdout":
      case "stderr":
        hasRawOutput = true;
        return event.data;
      case "tool_call": {
        if (event.tool !== "bash") return "";
        // The worker's CLI parser derives these calls from already visible text.
        if (hasRawOutput && /^call_\d+_[a-z0-9]{4}$/.test(event.callId)) return "";
        const command = event.args.command ?? event.args.cmd;
        if (typeof command !== "string" || !command.trim()) return "";
        commands.add(event.callId);
        return "$ " + command + "\n";
      }
      case "tool_result": {
        if (!commands.delete(event.callId)) return "";
        let text = event.output;
        if (text && !text.endsWith("\n")) text += "\n";
        if (event.exitCode !== undefined && event.exitCode !== 0) {
          text += "[exit " + event.exitCode + "]\n";
        } else if (event.isError) {
          text += "[command failed]\n";
        }
        return text;
      }
      case "error":
        return event.message + "\n";
      default:
        return "";
    }
  };
}
