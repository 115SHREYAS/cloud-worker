import { z } from "zod";

export const ConnectedProviderSchema = z.enum(["codex", "claude", "opencode", "grok-build"]);
export type ConnectedProvider = z.infer<typeof ConnectedProviderSchema>;

export const AuthModeSchema = z.enum(["subscription", "api_key"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

// Only display data crosses the browser boundary. Device grants and
// refresh tokens stay with the server-side sign-in session.
export const ProviderAuthFlowSchema = z.object({
  id: z.string(),
  provider: ConnectedProviderSchema,
  userId: z.string(),
  phase: z.enum(["starting", "waiting_for_user", "verifying", "succeeded", "failed", "cancelled"]),
  authorizationUrl: z.string().url().optional(),
  userCode: z.string().optional(),
  terminalPublicKey: z.string().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export type ProviderAuthFlow = z.infer<typeof ProviderAuthFlowSchema>;

export const TerminalInputSchema = z.object({
  flowId: z.string().uuid(),
  // One RSA-3072 ciphertext from the browser, addressed to the sandbox.
  ciphertext: z.string().regex(/^[A-Za-z0-9+/]{512}$/),
});

export const UserSchema = z.object({
  id: z.string(),
  githubId: z.number().int().positive(),
  username: z.string(),
  email: z.string().email(),
  avatarUrl: z.string().url(),
  defaultModel: z.string().default("codex"),
  defaultAuthMode: AuthModeSchema.default("subscription"),
  onboardingCompleted: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type User = z.infer<typeof UserSchema>;

export const UserPublicProfileSchema = UserSchema.omit({
  createdAt: true,
  updatedAt: true,
});

export type UserPublicProfile = z.infer<typeof UserPublicProfileSchema>;

export const ClaudeApiKeySchema = z.string().trim().regex(
  /^sk-ant-api\d+-[A-Za-z0-9_-]+$/,
  "Enter a Claude Console API key.",
);

export const OpenCodeGoKeySchema = z.string().trim().regex(
  /^oc_sk_[A-Za-z0-9_-]+$/,
  "Enter an OpenCode Console API key starting with oc_sk_.",
).max(512);

export const SaveCredentialsInputSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("codex"),
    authMode: AuthModeSchema,
    credential: z.string().min(1, "Credential cannot be empty"),
  }),
  z.object({
    provider: z.literal("claude"),
    authMode: z.literal("api_key"),
    credential: ClaudeApiKeySchema,
  }),
  z.object({
    provider: z.literal("opencode"),
    authMode: z.literal("api_key"),
    credential: OpenCodeGoKeySchema,
  }),
]);

export type SaveCredentialsInput = z.infer<typeof SaveCredentialsInputSchema>;

export const UpdateOnboardingInputSchema = z.object({
  onboardingCompleted: z.boolean().optional(),
  defaultModel: z.string().optional(),
  defaultAuthMode: AuthModeSchema.optional(),
});

export type UpdateOnboardingInput = z.infer<typeof UpdateOnboardingInputSchema>;

export const ConfiguredProviderSchema = z.object({
  provider: ConnectedProviderSchema,
  authMode: AuthModeSchema,
  updatedAt: z.string(),
});

export type ConfiguredProvider = z.infer<typeof ConfiguredProviderSchema>;

export const UserSettingsSchema = z.object({
  user: UserPublicProfileSchema,
  configuredProviders: z.array(ConfiguredProviderSchema),
  linkedInstallationsCount: z.number().int().nonnegative(),
});

export type UserSettings = z.infer<typeof UserSettingsSchema>;
