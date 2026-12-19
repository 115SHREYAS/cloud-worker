import type { ConnectedProvider, SaveCredentialsInput } from "@cloud-worker/shared";

interface ProviderDetails {
  name: string;
  signIn: string;
  instructions: string;
  tagline: string;
}

interface ApiKeyDetails {
  keyPlaceholder: string;
  keyUrl: string;
  keyLink: string;
  keyHint: string;
}

export const providers = {
  codex: {
    name: "OpenAI Codex",
    signIn: "Sign in with ChatGPT",
    instructions: "Approve the device code in your browser to use your ChatGPT plan.",
    tagline: "Use ChatGPT or an OpenAI API key.",
    keyPlaceholder: "sk-proj-...",
    keyUrl: "https://platform.openai.com/api-keys",
    keyLink: "Get an OpenAI API key",
    keyHint: "API usage is billed separately from your ChatGPT subscription.",
  },
  claude: {
    name: "Claude",
    tagline: "Use your subscription in Claude Code or a Console API key.",
    signIn: "Sign in inside Claude Code",
    instructions: "Starts a private E2B sandbox for one task and its follow-ups. Sign in directly to Claude Code, then start your task within 10 minutes.",
    keyPlaceholder: "sk-ant-api03-...",
    keyUrl: "https://platform.claude.com/settings/keys",
    keyLink: "Get a Claude API key",
    keyHint: "Create an API key and paste it here. Claude Console bills API usage separately from Claude.ai subscriptions.",
  },
  opencode: {
    name: "OpenCode",
    tagline: "Use an OpenCode Go subscription or a workspace API key.",
    signIn: "Sign in with OpenCode Go",
    instructions: "Approve the device code and choose your Go workspace. Only models on your Go plan will appear.",
    keyPlaceholder: "oc_sk_...",
    keyUrl: "https://opencode.ai/console",
    keyLink: "Get an OpenCode API key",
    keyHint: "Under Account → Personal API keys, create a key for your workspace and paste it here. Free models require the OpenCode app.",
  },
  "grok-build": {
    name: "Grok Build",
    signIn: "Sign in with Grok Build",
    instructions: "Approve the connection in your browser. Grok Build creates a key for Cloud Worker. Tasks use your subscription allowance. Your plan’s usage limits and overage rates apply.",
    tagline: "Use your Grok Build subscription.",
  },
} satisfies Record<ConnectedProvider, ProviderDetails> & Record<SaveCredentialsInput["provider"], ApiKeyDetails>;

export const taskProviders = {
  ...providers,
  antigravity: {
    name: "Google Antigravity",
    tagline: "Sign in with Google when each task starts.",
  },
};
