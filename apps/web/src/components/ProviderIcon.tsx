import Image from "next/image";
import { Terminal } from "lucide-react";
import type { ConnectedProvider } from "@cloud-worker/shared";

const providerIcons = {
  // https://marketplace.visualstudio.com/items?itemName=openai.chatgpt
  codex: "/providers/codex.png",
  // https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code
  claude: "/providers/claude-code.png",
} satisfies Record<Exclude<ConnectedProvider, "opencode">, string>;

export function ProviderIcon({
  provider,
  size = 16,
}: {
  provider: ConnectedProvider;
  size?: number;
}) {
  if (provider === "opencode") return <Terminal size={size} aria-hidden="true" className="shrink-0" />;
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
