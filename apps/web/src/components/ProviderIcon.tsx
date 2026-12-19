import Image from "next/image";
import { Sparkles } from "lucide-react";
import type { ModelOption } from "@cloud-worker/shared";

const providerIcons = {
  // https://marketplace.visualstudio.com/items?itemName=openai.chatgpt
  codex: "/providers/codex.png",
  // https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code
  claude: "/providers/claude-code.png",
  opencode: "/providers/opencode.svg",
  "grok-build": "/providers/grok-build.svg",
} satisfies Record<Exclude<ModelOption["provider"], "antigravity">, string>;

export function ProviderIcon({
  provider,
  size = 16,
}: {
  provider: ModelOption["provider"];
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
