"use client";

import { useEffect, useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "../../lib/api";
import { Loader2 } from "lucide-react";

import { Brand, GitHubLogo, SiteHeader } from "../../components/Brand";

const oauthErrors = new Map([
  ["oauth_state_mismatch", "The sign-in session expired. Try signing in again."],
  ["missing_oauth_code", "GitHub authorization was cancelled or did not return a code."],
  ["bad_verification_code", "The GitHub authorization code expired. Try signing in again."],
  ["oauth_failed", "GitHub sign-in could not be completed. Try again."],
  ["oauth_internal_error", "A server error interrupted GitHub sign-in. Try again."],
]);

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const errorParam = searchParams.get("error");
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const errorMessage = errorParam && errorParam !== dismissedError
    ? oauthErrors.get(errorParam) ?? "GitHub sign-in failed. Try again."
    : null;

  useEffect(() => {
    let ignore = false;
    async function checkExistingAuth() {
      try {
        const user = await getCurrentUser();
        if (!ignore && user) {
          router.replace("/");
          return;
        }
      } catch {
        // Not authenticated
      } finally {
        if (!ignore) {
          setCheckingAuth(false);
        }
      }
    }

    checkExistingAuth();
    return () => {
      ignore = true;
    };
  }, [router]);

  const handleGitHubLogin = () => {
    setIsLoggingIn(true);
    setDismissedError(errorParam);
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/api/auth/github";
  };

  if (checkingAuth) {
    return (
      <div suppressHydrationWarning className="flex min-h-screen w-full items-center justify-center bg-background text-zinc-100">
        <div suppressHydrationWarning className="flex items-center gap-3 text-sm text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>Checking session...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh w-full flex-col bg-background">
      <SiteHeader>
        <Brand href="/" />
        <Link href="/" className="cw-button cw-button-secondary">Back to home</Link>
      </SiteHeader>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-6 py-16">
        <h1 className="text-4xl font-semibold tracking-[-0.05em]">
          {mode === "signin" ? "Sign in to Cloud Worker" : "Create an account"}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-zinc-400">
          {mode === "signin"
            ? "Continue with GitHub to access your repositories and threads."
            : "Use your GitHub account to connect a repository and start your first thread."}
        </p>

        {errorMessage && (
          <p role="alert" className="mt-5 rounded-lg border border-rose-900/60 bg-rose-950/40 p-3 text-sm text-rose-200">
            {errorMessage}
          </p>
        )}

        <button
          type="button"
          onClick={handleGitHubLogin}
          disabled={isLoggingIn}
          className="cw-button cw-button-primary mt-7 min-h-11 w-full"
        >
          {isLoggingIn ? <Loader2 className="size-4 animate-spin" /> : <GitHubLogo />}
          {isLoggingIn ? "Connecting to GitHub…" : mode === "signin" ? "Continue with GitHub" : "Sign up with GitHub"}
        </button>

        <div className="mt-6 flex flex-wrap gap-x-2 gap-y-1 border-t border-line pt-5 text-sm text-zinc-400">
          {mode === "signin" ? "New to Cloud Worker?" : "Already have an account?"}
          <button
            type="button"
            onClick={() => {
              setMode(mode === "signin" ? "signup" : "signin");
              setDismissedError(errorParam);
            }}
            className="cursor-pointer font-medium text-accent hover:underline"
          >
            {mode === "signin" ? "Create an account" : "Sign in"}
          </button>
        </div>
      </main>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div suppressHydrationWarning className="flex min-h-screen w-full items-center justify-center bg-background text-zinc-100">
          <div suppressHydrationWarning className="flex items-center gap-3 text-sm text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-accent" />
            <span>Loading...</span>
          </div>
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
