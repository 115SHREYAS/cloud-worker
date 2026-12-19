"use client";

import { useEffect, useRef, useState } from "react";
import type { ConnectedProvider, ProviderAuthFlow } from "@cloud-worker/shared";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { cancelProviderLoginFlow, fetchProviderFlowStatus, sendTerminalInput, startProviderLoginFlow } from "../lib/api";
import { providers } from "../lib/providers";

export function SubscriptionLogin({ provider, onConnected, disabled }: {
  provider: ConnectedProvider;
  onConnected: (message: string) => void;
  disabled?: boolean;
}) {
  const [flow, setFlow] = useState<ProviderAuthFlow | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<string | null>(null);
  const meta = providers[provider];

  useEffect(() => () => {
    if (active.current) void cancelProviderLoginFlow(active.current).catch(() => {});
    active.current = null;
  }, []);

  async function start() {
    setPending(true);
    setError("");
    setCopied(false);
    setSent(false);
    let attempt = "starting-" + Date.now();
    active.current = attempt;
    try {
      const { flow: initial } = await startProviderLoginFlow(provider);
      if (active.current !== attempt) {
        void cancelProviderLoginFlow(initial.id).catch(() => {});
        return;
      }
      attempt = initial.id;
      active.current = initial.id;
      let current = initial;
      while (active.current === initial.id) {
        if (current.phase === "succeeded") {
          active.current = null;
          onConnected(current.message || `${meta.name} connected.`);
          return;
        }
        if (current.phase === "failed" || current.phase === "cancelled") {
          throw new Error(current.error || "Sign-in cancelled.");
        }
        setFlow(current);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (active.current !== initial.id) return;
        try {
          current = (await fetchProviderFlowStatus(initial.id)).flow;
        } catch (err) {
          // A transient network interruption shouldn't destroy a live login VM.
          if (err instanceof TypeError && Date.now() < current.expiresAt) continue;
          throw err;
        }
      }
    } catch (err) {
      if (active.current !== attempt) return;
      cancel();
      setError(err instanceof Error ? err.message : "Could not sign in. Try again.");
    }
  }

  function cancel() {
    if (active.current) void cancelProviderLoginFlow(active.current).catch(() => {});
    active.current = null;
    setPending(false);
    setFlow(null);
  }

  async function sendInput() {
    const field = input.current;
    if (!field?.value.trim() || !flow?.terminalPublicKey) return;
    setError("");
    try {
      const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(flow.terminalPublicKey), (c) => c.charCodeAt(0)),
        { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
      const bytes = new TextEncoder().encode(field.value.trim());
      field.value = "";
      const ciphertext = await crypto.subtle.encrypt("RSA-OAEP", key, bytes);
      await sendTerminalInput(flow.id, btoa(String.fromCharCode(...new Uint8Array(ciphertext))));
      setSent(true);
    } catch {
      setError("Could not send input to Claude Code. Check the code and try again.");
    }
  }

  return (
    <div className="space-y-3 text-xs text-zinc-300">
      <p className="leading-relaxed text-zinc-400">{meta.instructions}</p>
      {provider === "codex" && (
        <p className="rounded-md border border-line bg-panel px-3 py-2.5 leading-relaxed text-zinc-300">
          Before signing in, enable <strong className="font-medium text-foreground">device code sign-in for Codex, Excel, PowerPoint, and Word</strong>
          {" in "}
          <a
            href="https://chatgpt.com/#settings/Security"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent underline underline-offset-2"
          >
            ChatGPT Security Settings
          </a>
          . If you already started signing in, cancel and try again.
        </p>
      )}
      {!pending ? (
        <button type="button" className="cw-button cw-button-primary" onClick={start} disabled={disabled}>
          {meta.signIn}
        </button>
      ) : (
        <>
          <div className="flex items-center gap-2" role="status">
            <Loader2 className="size-3.5 animate-spin" />
            {flow?.phase === "verifying" ? "Verifying…" : flow?.authorizationUrl
              ? "Waiting for approval…" : provider === "claude" ? "Starting Claude Code in E2B…"
              : provider === "grok-build" ? "Preparing sign-in…" : "Getting device code…"}
            <button type="button" className="ml-auto text-zinc-400 hover:text-white" onClick={cancel}>Cancel</button>
          </div>
          {flow?.phase === "waiting_for_user" && (
            <>
              {flow.userCode && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-black/40 p-3">
                  <code className="select-all text-base tracking-widest text-zinc-100">{flow.userCode}</code>
                  <button type="button" className="flex items-center gap-1.5" onClick={async () => {
                    if (!flow.userCode) return;
                    try { await navigator.clipboard.writeText(flow.userCode); setCopied(true); }
                    catch { setError("Select the code to copy it manually."); }
                  }}><Copy className="size-3" />{copied ? "Copied" : "Copy code"}</button>
                </div>
              )}
              {flow.authorizationUrl && (
                <a href={flow.authorizationUrl} target="_blank" rel="noopener noreferrer" className="cw-button cw-button-secondary text-xs">
                  {provider === "claude" ? "Open Claude Code’s sign-in page" : provider === "grok-build"
                    ? "Continue to Grok Build" : "Open authorization page"} <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              )}
              {flow.terminalPublicKey && (
                <div className="space-y-2 rounded-lg border border-line bg-black/40 p-3">
                  <label className="block space-y-2">
                    <span className="font-mono text-zinc-100">Claude Code · sandbox terminal</span>
                    <span className="block">If prompted, paste the full one-time code from Anthropic, including the #. Only this sandbox can decrypt it.</span>
                    <input type="password" autoComplete="off" ref={input} aria-label="Claude Code terminal input"
                      className="w-full rounded-md border border-line bg-panel p-2" onChange={() => setSent(false)}
                      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void sendInput(); } }} />
                  </label>
                  <button className="cw-button cw-button-primary" type="button" onClick={sendInput} disabled={sent}>
                    {sent ? "Sent to Claude Code" : "Send to Claude Code"}
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
    </div>
  );
}
