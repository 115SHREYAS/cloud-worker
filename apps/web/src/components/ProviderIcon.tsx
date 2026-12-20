import Image from "next/image";
import type { ModelOption } from "@cloud-worker/shared";

const providerIcons = {
  // https://marketplace.visualstudio.com/items?itemName=openai.chatgpt
  codex: "/providers/codex.png",
  // https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code
  claude: "/providers/claude-code.png",
  opencode: "/providers/opencode.svg",
  // https://antigravity.google/press/
  antigravity: "/providers/antigravity.svg",
  "grok-build": "/providers/grok-build.svg",
} satisfies Record<ModelOption["provider"], string>;

export function ProviderIcon({
  provider,
  size = 16,
}: {
  provider: ModelOption["provider"];
  size?: number;
}) {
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
