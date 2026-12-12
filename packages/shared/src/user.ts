import { z } from "zod";

export const ConnectedProviderSchema = z.enum(["codex", "claude", "opencode"]);
export type ConnectedProvider = z.infer<typeof ConnectedProviderSchema>;

export const AuthModeSchema = z.enum(["subscription", "api_key"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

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
  "Enter an OpenCode Console API key from a workspace with an active Go plan.",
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
