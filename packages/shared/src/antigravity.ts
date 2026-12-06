import { z } from "zod";

export const AntigravityCodeSchema = z.object({
  code: z.string().trim().regex(/^[\w./~-]{1,2048}$/, "Enter the one-time code from Google"),
});

const GoogleAuthorizationUrlSchema = z.string().max(8192).url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const state = url.searchParams.get("state");
  return url.origin === "https://accounts.google.com" &&
    ["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname) &&
    !url.username && !url.password && !url.hash && !!state &&
    url.searchParams.getAll("state").length === 1 &&
    url.searchParams.getAll("redirect_uri").length === 1 &&
    url.searchParams.getAll("response_type").length === 1 &&
    url.searchParams.get("response_type") === "code" &&
    url.searchParams.get("redirect_uri") === "https://antigravity.google/oauth-callback";
});

export const AntigravityAuthChallengeSchema = z.object({
  authorizationUrl: GoogleAuthorizationUrlSchema,
  expiresAt: z.number().int().positive(),
});

export type AntigravityAuthChallenge = z.infer<typeof AntigravityAuthChallengeSchema>;

export const AntigravityVerificationUrlSchema = z.string().max(8192).url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === "https://accounts.google.com" &&
    ["/signin/continue", "/v3/signin/continue"].includes(url.pathname) &&
    !url.username && !url.password && !url.hash;
});

export const AntigravityVerificationRetrySchema = z.object({ challengeId: z.string().uuid() });

export const AntigravityVerificationChallengeSchema = AntigravityVerificationRetrySchema.extend({
  url: AntigravityVerificationUrlSchema.nullable(),
  expiresAt: z.number().int().positive(),
});

export type AntigravityVerificationChallenge = z.infer<typeof AntigravityVerificationChallengeSchema>;

export const AntigravityRuntimeChallengeSchema = AntigravityAuthChallengeSchema.extend({
  pid: z.number().int().positive(),
});
