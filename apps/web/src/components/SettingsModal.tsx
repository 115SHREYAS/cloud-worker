"use client";

import { useState, useEffect, useRef } from "react";
import type { GitHubRepository, ConnectedProvider, UserPublicProfile } from "@cloud-worker/shared";
import {
  fetchAuthStatus,
  saveUserCredentials,
  saveAuthSession,
} from "../lib/api";
import {
  X,
  KeyRound,
  Check,
  AlertCircle,
  Loader2,
  ExternalLink,
  LogOut,
  User,
  Cpu,
  FolderGit2,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { providers } from "../lib/providers";
import { SubscriptionLogin } from "./SubscriptionLogin";
import { ProviderIcon } from "./ProviderIcon";
import { RepositorySettings } from "./RepositorySettings";

export type SettingsTab = "account" | "repositories" | "provider";

const settingsTabs = [
  { id: "account", label: "Account", icon: User },
  { id: "repositories", label: "Repositories", icon: FolderGit2 },
  { id: "provider", label: "Provider", icon: Cpu },
] satisfies { id: SettingsTab; label: string; icon: typeof User }[];

interface StatusInfo {
  configured: boolean;
  authMode?: "subscription" | "api_key";
}

async function loadProviderStatuses(): Promise<Record<ConnectedProvider, StatusInfo>> {
  const status = (provider: ConnectedProvider) => fetchAuthStatus(provider).catch(() => ({ configured: false }));
  const [codex, claude, opencode] = await Promise.all([status("codex"), status("claude"), status("opencode")]);
  return { codex, claude, opencode };
}

interface SettingsModalProps {
  onClose: () => void;
  currentUser: UserPublicProfile;
  initialTab: SettingsTab;
  onRepositoriesChange: (repositories: GitHubRepository[]) => void;
  onSignOut: () => Promise<void>;
}

export function SettingsModal({ onClose, currentUser, initialTab, onRepositoriesChange, onSignOut }: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [statuses, setStatuses] = useState<Record<ConnectedProvider, StatusInfo | null>>({
    codex: null,
    claude: null,
    opencode: null,
  });
  const [connectingProvider, setConnectingProvider] = useState<ConnectedProvider | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [manualCred, setManualCred] = useState("");
  const [showManualPaste, setShowManualPaste] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [useKey, setUseKey] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    let ignore = false;
    dialog?.showModal();

    loadProviderStatuses().then((statuses) => {
      if (!ignore) setStatuses(statuses);
    });

    return () => {
      ignore = true;
      dialog?.close();
    };
  }, []);

  const refreshStatus = async () => {
    setStatuses(await loadProviderStatuses());
  };

  const openConnectPanel = (prov: ConnectedProvider) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setUseKey(false);
    setConnectingProvider(prov);
    setShowManualPaste(false);
    setApiKey("");
    setManualCred("");
  };

  const closeConnectPanel = () => {
    setConnectingProvider(null);
    setApiKey("");
    setManualCred("");
    setErrorMsg(null);
  };

  const handleSaveApiKey = async (prov: ConnectedProvider) => {
    const trimmed = apiKey.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setIsBusy(true);
    try {
      await saveUserCredentials({ provider: prov, authMode: "api_key", credential: trimmed });
      setSuccessMsg(`Connected ${providers[prov].name} via API key.`);
      setConnectingProvider(null);
      setApiKey("");
      await refreshStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveManual = async () => {
    const trimmed = manualCred.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setIsBusy(true);
    try {
      try {
        await saveUserCredentials({ provider: "codex", authMode: "subscription", credential: trimmed });
      } catch {
        await saveAuthSession("codex", trimmed);
      }
      setSuccessMsg("Connected OpenAI Codex via pasted credentials.");
      setConnectingProvider(null);
      setManualCred("");
      await refreshStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSignOutClick = async () => {
    setIsSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setIsSigningOut(false);
    }
  };

  const statusChip = (prov: ConnectedProvider) => {
    const status = statuses[prov];
    if (!status) {
      return (
        <span className="flex items-center gap-1.5 text-[11px] font-mono text-zinc-500">
          <Loader2 className="w-3 h-3 animate-spin" /> Checking...
        </span>
      );
    }
    if (status.configured) {
      return (
        <span className="flex items-center gap-1.5 text-[11px] font-mono font-medium text-emerald-400">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          Connected · {status.authMode === "api_key" ? "API key" : "Subscription"}
        </span>
      );
    }
    return (
      <span className="flex items-center gap-1.5 text-[11px] font-mono text-zinc-500">
        <span className="h-1.5 w-1.5 rounded-full bg-zinc-600" />
        Not connected
      </span>
    );
  };

  const renderConnectPanel = (prov: ConnectedProvider) => {
    const meta = providers[prov];

    return (
      <div className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950/80 p-4 space-y-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-zinc-200">Connect {meta.name}</span>
          <button
            type="button"
            onClick={closeConnectPanel}
            disabled={isBusy}
            className="text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
          >
            Cancel
          </button>
        </div>

        {errorMsg && (
          <div role="alert" className="flex items-center gap-2 text-xs text-rose-300">
            <AlertCircle className="size-4 shrink-0" />
            {errorMsg}
          </div>
        )}

        <div className="flex gap-1 rounded-lg border border-line bg-panel p-1">
          {[false, true].map((key) => (
            <button key={String(key)} type="button" aria-pressed={useKey === key} disabled={isBusy}
              onClick={() => { setUseKey(key); setApiKey(""); setManualCred(""); setErrorMsg(null); }}
              className="flex-1 rounded-md px-2 py-1.5 text-xs font-medium text-zinc-400 aria-pressed:bg-zinc-800 aria-pressed:text-white">
              {key ? "API key" : "Subscription"}
            </button>
          ))}
        </div>
        {!useKey ? (
          <SubscriptionLogin key={prov} provider={prov} disabled={isBusy} onConnected={(message) => {
            setSuccessMsg(message);
            closeConnectPanel();
            void refreshStatus();
          }} />
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 space-y-2.5">
            <div className="flex flex-wrap items-start gap-2.5">
              <span className="mt-0.5 flex items-center justify-center w-6 h-6 rounded-md bg-zinc-500/10 text-zinc-400 border border-zinc-500/20 shrink-0">
                <KeyRound className="w-3 h-3" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-zinc-200">API key</p>
                <p className="text-[11px] text-zinc-400 leading-relaxed mt-0.5">{meta.keyHint}</p>
              </div>
              <a
                href={meta.keyUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 transition-colors shrink-0"
              >
                <span>{meta.keyLink}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
            <form className="flex gap-2" onSubmit={(event) => {
              event.preventDefault();
              void handleSaveApiKey(prov);
            }}>
              <input
                type="password"
                aria-label={`${meta.name} API key`}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={meta.keyPlaceholder}
                autoComplete="off"
                className="min-w-0 flex-1 px-3 py-2 text-xs font-mono bg-zinc-900 border border-zinc-800 rounded-lg text-zinc-200 placeholder-zinc-500 focus:outline-hidden focus:border-blue-500 focus:ring-1 focus:ring-blue-500 transition-colors"
              />
              <button
                type="submit"
                disabled={isBusy || !apiKey.trim()}
                className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium cursor-pointer transition-colors disabled:opacity-50"
              >
                {isBusy ? "Connecting..." : "Connect"}
              </button>
            </form>
          </div>
        )}

        {!useKey && prov === "codex" && (
        <div className="pt-1 border-t border-zinc-800/60">
          <button
            type="button"
            onClick={() => setShowManualPaste(!showManualPaste)}
            className="flex items-center justify-between w-full text-xs text-zinc-400 hover:text-zinc-200 transition-colors py-1 cursor-pointer"
          >
            <span>Or paste session credentials manually</span>
            {showManualPaste ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {showManualPaste && (
            <div className="mt-3 space-y-2.5">
              <label className="block text-xs font-medium text-zinc-300">Session JSON (~/.codex/auth.json)</label>
              <textarea
                rows={3}
                value={manualCred}
                onChange={(e) => setManualCred(e.target.value)}
                placeholder="Paste ~/.codex/auth.json content..."
                className="w-full px-3 py-2 text-xs font-mono bg-zinc-900 border border-zinc-800 rounded-lg text-zinc-200 placeholder-zinc-500 focus:outline-hidden focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 transition-colors resize-none leading-relaxed"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleSaveManual}
                  disabled={isBusy || !manualCred.trim()}
                  className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium cursor-pointer transition-colors disabled:opacity-50"
                >
                  {isBusy ? "Saving..." : "Save credentials"}
                </button>
              </div>
            </div>
          )}
        </div>
        )}
      </div>
    );
  };

  const providerRow = (prov: ConnectedProvider) => {
    const meta = providers[prov];
    const status = statuses[prov];
    const isConnected = status?.configured === true;

    return (
      <div key={prov} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <ProviderIcon provider={prov} size={24} />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-zinc-100 truncate">{meta.name}</p>
              <p className="text-xs leading-relaxed text-zinc-400">{meta.tagline}</p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
            {statusChip(prov)}
            <button
              type="button"
              aria-expanded={connectingProvider === prov}
              disabled={isBusy}
              onClick={() => (connectingProvider === prov ? closeConnectPanel() : openConnectPanel(prov))}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                isConnected
                  ? "text-zinc-300 hover:text-zinc-100 border border-zinc-800 hover:border-zinc-700 hover:bg-zinc-900"
                  : "bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs"
              }`}
            >
              {connectingProvider === prov ? "Close" : isConnected ? "Update" : "Connect"}
            </button>
          </div>
        </div>

        {connectingProvider === prov && renderConnectPanel(prov)}
      </div>
    );
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="settings-modal-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto max-h-none w-[calc(100%-1.5rem)] max-w-3xl overflow-hidden rounded-xl border border-line bg-background p-0 text-foreground shadow-xl backdrop:bg-black/70"
    >
      <div className="flex max-h-[calc(100dvh-1.5rem)] flex-col sm:max-h-[90dvh] sm:flex-row">
        {/* Tab rail */}
        <aside className="flex shrink-0 flex-col border-b border-line bg-panel sm:w-44 sm:border-r sm:border-b-0">
          <div className="flex items-center justify-between px-4 py-3 sm:border-b sm:border-line">
            <div className="flex items-center gap-2">
              <span className="flex items-center justify-center w-7 h-7 rounded-lg bg-blue-500/10 text-blue-400 border border-blue-500/20">
                <KeyRound className="w-4 h-4" />
              </span>
              <h2 id="settings-modal-title" className="text-sm font-semibold text-zinc-100">
                Settings
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="p-1 rounded-md text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav aria-label="Settings sections" className="grid grid-cols-3 gap-1 p-2 sm:flex sm:flex-col">
            {settingsTabs.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                aria-pressed={tab === id}
                className={`flex w-full items-center justify-center gap-2 rounded-lg px-2 py-2 text-xs font-medium transition-colors cursor-pointer sm:justify-start sm:px-3 ${
                  tab === id
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
                }`}
              >
                <Icon className="hidden size-3.5 shrink-0 sm:block" />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </aside>

        {/* Content */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {tab === "account" ? (
            <div className="p-5 sm:p-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100">Account</h3>
                <p className="text-xs text-zinc-400 mt-0.5">Your Cloud Worker profile and session.</p>
              </div>

              {currentUser && (
                <div className="flex items-center gap-3 p-4 rounded-xl border border-zinc-800 bg-zinc-900/40">
                  {currentUser.avatarUrl ? (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={currentUser.avatarUrl}
                      alt={currentUser.username}
                      className="w-10 h-10 rounded-full border border-zinc-800 object-cover shrink-0"
                    />
                  ) : (
                    <div className="w-10 h-10 rounded-full bg-blue-500/20 text-blue-400 border border-blue-500/30 flex items-center justify-center text-sm font-bold shrink-0">
                      {currentUser.username[0]?.toUpperCase() || "U"}
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-zinc-100 truncate font-mono">{currentUser.username}</p>
                    <p className="text-xs text-zinc-400 truncate">{currentUser.email}</p>
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                <p className="text-xs font-medium text-zinc-200">Session</p>
                <p className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">
                  Signing out ends this browser session. Your connected providers and tasks stay intact.
                </p>
                <button
                  type="button"
                  onClick={handleSignOutClick}
                  disabled={isSigningOut}
                  className="mt-3 flex items-center gap-2 px-3.5 py-2 rounded-lg border border-rose-500/30 bg-rose-950/40 hover:bg-rose-900/40 text-rose-300 text-xs font-medium cursor-pointer transition-colors disabled:opacity-50"
                >
                  {isSigningOut ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogOut className="w-3.5 h-3.5" />}
                  <span>{isSigningOut ? "Signing out..." : "Sign out"}</span>
                </button>
              </div>
            </div>
          ) : tab === "repositories" ? (
            <RepositorySettings userId={currentUser.id} onRepositoriesChange={onRepositoriesChange} />
          ) : (
            <div className="p-5 sm:p-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-zinc-100">Provider</h3>
                <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                  Connect an account here, then choose its models when you start a task.
                </p>
              </div>

              {successMsg && (
                <div role="status" className="flex items-center gap-2 p-3 rounded-lg bg-blue-950/40 border border-blue-900/60 text-blue-300 text-xs">
                  <Check className="w-4 h-4 shrink-0" />
                  <span>{successMsg}</span>
                </div>
              )}

              <div className="space-y-3">{providerRow("codex")}{providerRow("claude")}{providerRow("opencode")}</div>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
