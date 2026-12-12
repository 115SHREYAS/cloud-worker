"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { AntigravityAuthChallenge, AntigravityVerificationChallenge } from "@cloud-worker/shared";
import { fetchAntigravityChallenge, fetchAntigravityVerification, retryAntigravityTurn, submitAntigravityCode } from "../lib/api";

export function AntigravitySignIn({ taskId }: { taskId: string }) {
  const [challenge, setChallenge] = useState<AntigravityAuthChallenge | null>(null);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const current = await fetchAntigravityChallenge(taskId);
        if (active) setChallenge(current);
      } catch {
        // The next poll can recover a temporary connection failure.
      }
      if (active) timer = setTimeout(poll, 1500);
    }
    if (!submitted) void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [taskId, submitted]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!code.trim() || submitting || submitted) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await submitAntigravityCode(taskId, code.trim());
      setCode("");
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit the code.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="antigravity-sign-in" className="m-3 rounded-xl border border-blue-500/25 bg-[#12131b] p-4 text-sm text-zinc-200 sm:m-4">
      <h2 id="antigravity-sign-in" className="font-medium text-white">Sign in to Google for this task</h2>
      <p className="mt-1 text-xs text-zinc-400">
        Open Google sign-in, then paste the one-time code here and select Continue.
      </p>
      <p className="mt-1 text-xs text-zinc-400">
        This task uses your personal Antigravity quota. Google may use interactions to improve its services. Avoid sharing confidential data you do not want sent to Google. <a href="https://antigravity.google/terms/" target="_blank" rel="noreferrer" className="text-blue-300 underline">Google’s terms</a>
      </p>
      {submitted ? (
        <p role="status" className="mt-3 text-xs text-zinc-300">Verifying sign-in…</p>
      ) : challenge ? (
        <form onSubmit={handleSubmit} className="mt-3 flex flex-wrap items-end gap-3">
          <a href={challenge.authorizationUrl} target="_blank" rel="noreferrer" className="rounded-lg border border-blue-500/40 px-3 py-2 text-xs font-medium text-blue-200 hover:bg-blue-500/10">Open Google sign-in</a>
          <label className="flex min-w-44 flex-1 flex-col gap-1 text-xs text-zinc-300">
            One-time code from Google
            <input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false} type="password" maxLength={2048} className="rounded-lg border border-zinc-700 bg-[#0b0c10] px-3 py-2 text-zinc-100 focus:border-blue-400 focus:outline-none" />
          </label>
          <button type="submit" disabled={!code.trim() || submitting} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50">{submitting ? "Submitting…" : "Continue"}</button>
        </form>
      ) : (
        <p role="status" className="mt-3 text-xs text-zinc-400">Preparing the Google sign-in link…</p>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-rose-300">{error}</p>}
    </section>
  );
}

export function AntigravityVerification({ taskId }: { taskId: string }) {
  const [challenge, setChallenge] = useState<AntigravityVerificationChallenge>();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    fetchAntigravityVerification(taskId).then((value) => {
      if (active) setChallenge(value);
    }).catch((err: unknown) => {
      if (active) {
        setError(err instanceof Error ? err.message : "Could not load the Google verification request.");
      }
    });
    return () => { active = false; };
  }, [taskId, loadAttempt]);

  function reloadVerification() {
    setError(undefined);
    setLoadAttempt((attempt) => attempt + 1);
  }

  async function retry() {
    if (!challenge || retrying) return;
    setRetrying(true);
    setError(undefined);
    try {
      await retryAntigravityTurn(taskId, challenge.challengeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not retry the Antigravity turn.");
      setRetrying(false);
    }
  }

  return (
    <section aria-labelledby="antigravity-verification" className="m-3 rounded-xl border border-blue-500/25 bg-[#12131b] p-4 text-sm text-zinc-200 sm:m-4">
      <h2 id="antigravity-verification" className="font-medium text-white">Verify your Google account</h2>
      <p className="mt-1 text-xs text-zinc-400">
        Finish verification with the same Google account you used to sign in, then retry the turn.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {challenge?.url ? (
          <a href={challenge.url} target="_blank" rel="noreferrer" className="rounded-lg border border-blue-500/40 px-3 py-2 text-xs font-medium text-blue-200 hover:bg-blue-500/10">Verify with Google</a>
        ) : !challenge && !error ? (
          <p role="status" className="text-xs text-zinc-400">Loading the verification link…</p>
        ) : challenge && (
          <p className="text-xs text-zinc-400">Open Antigravity with the same account to check for Google’s verification prompt.</p>
        )}
        {error && !challenge && (
          <button type="button" onClick={reloadVerification} className="rounded-lg border border-blue-500/40 px-3 py-2 text-xs font-medium text-blue-200 hover:bg-blue-500/10">Reload verification link</button>
        )}
        <button type="button" onClick={retry} disabled={retrying || !challenge} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50">{retrying ? "Retrying…" : "Retry turn"}</button>
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-rose-300">{error}</p>}
    </section>
  );
}
