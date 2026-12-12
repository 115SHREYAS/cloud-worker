import Image from "next/image";
import { Sparkles } from "lucide-react";
import type { Harness } from "@cloud-worker/shared";

const providerIcons: Record<"codex" | "claude", string> = {
  // https://marketplace.visualstudio.com/items?itemName=openai.chatgpt
  codex: "/providers/codex.png",
  // https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code
  claude: "/providers/claude-code.png",
};

export function ProviderIcon({
  provider,
  size = 16,
}: {
  provider: Harness;
  size?: number;
}) {
  if (provider === "antigravity") return <Sparkles size={size} aria-hidden="true" className="shrink-0" />;
  return (
    <Image
      src={providerIcons[provider]}
      width={size}
      height={size}
      alt=""
      className="shrink-0 rounded-sm object-contain"
      style={{ width: size, height: size }}
      unoptimized
    />
  );
}
