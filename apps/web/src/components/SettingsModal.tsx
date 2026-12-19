"use client";

import { useState, useEffect, useRef } from "react";
import { ConnectedProviderSchema, type GitHubRepository, type ConnectedProvider, type UserPublicProfile } from "@cloud-worker/shared";
import {
  disconnectGrokBuild,
  fetchAuthStatus,
  saveUserCredentials,
  saveAuthSession,
} from "../lib/api";
import { BookOpen, ChevronDown, CircleUser, ExternalLink, FolderGit2, Loader2, Plug, Unplug, X } from "lucide-react";
import { providers } from "../lib/providers";
import { SubscriptionLogin } from "./SubscriptionLogin";
import { ProviderIcon } from "./ProviderIcon";
import { RepositorySettings } from "./RepositorySettings";
import { SkillSettings } from "./SkillSettings";
import { DeviceNotifications } from "./DeviceNotifications";
import { McpSettings } from "./McpSettings";

export type SettingsTab = "account" | "repositories" | "provider" | "skills" | "mcp";

const settingsTabs: SettingsTab[] = ["account", "repositories", "provider", "skills", "mcp"];
const settingsSections = {
  account: { title: "Account", icon: CircleUser, description: "Manage your profile and browser session." },
  repositories: { title: "Repositories", icon: FolderGit2, description: "Manage which GitHub repositories Cloud Worker can access." },
  provider: { title: "Providers", icon: Plug, description: "Connect an account to use its models in tasks." },
  skills: { title: "Skills", icon: BookOpen, description: "Manage the personal skills available to new Codex and Claude tasks." },
  mcp: { title: "MCP servers", icon: Unplug, description: "Connect remote tools and choose which ones agents can use." },
} satisfies Record<SettingsTab, { title: string; icon: typeof CircleUser; description: string }>;

interface StatusInfo {
  configured: boolean;
  authMode?: "subscription" | "api_key";
}

async function loadProviderStatuses() {
  const entries = await Promise.all(ConnectedProviderSchema.options.map(async (provider) => {
    const status = await fetchAuthStatus(provider).catch(() => ({ configured: false }));
    return [provider, status] as const;
  }));
  return Object.fromEntries(entries);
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
  const [statuses, setStatuses] = useState<Partial<Record<ConnectedProvider, StatusInfo>>>({});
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
  const section = settingsSections[tab];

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

  const handleDisconnectGrok = async () => {
    setIsBusy(true);
    setErrorMsg(null);
    try {
      await disconnectGrokBuild();
      setSuccessMsg("Grok Build disconnected. Revoke the Cloud Worker key in Grok Build to invalidate it there too.");
      closeConnectPanel();
      await refreshStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveApiKey = async (prov: Exclude<ConnectedProvider, "grok-build">) => {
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

  const providerStatus = (prov: ConnectedProvider) => {
    const status = statuses[prov];
    if (!status) {
      return (
        <span className="flex items-center gap-1.5 text-xs text-zinc-400">
          <Loader2 aria-hidden="true" className="size-3 motion-safe:animate-spin" /> Checking connection…
        </span>
      );
    }
    if (status.configured) {
      return (
        <span className="flex items-center gap-1.5 text-xs text-zinc-300">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
          {status.authMode === "api_key" ? "API key connected" : "Subscription connected"}
        </span>
      );
    }
    return (
      <span className="flex items-center gap-1.5 text-xs text-zinc-400">
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-zinc-600" />
        Not connected
      </span>
    );
  };

  const renderConnectPanel = (prov: ConnectedProvider) => {
    return (
      <div id={`settings-provider-${prov}`} className="space-y-4 border-t border-line bg-background px-3 py-4 sm:px-4">
        {errorMsg && (
          <p role="alert" className="break-words text-xs text-rose-300">
            {errorMsg}
          </p>
        )}

        {prov !== "grok-build" && (
          <div className="inline-flex max-w-full gap-1 rounded-lg border border-line bg-panel p-1" role="group" aria-label="Connection method">
            {[false, true].map((key) => (
              <button key={String(key)} type="button" aria-pressed={useKey === key} disabled={isBusy}
                onClick={() => { setUseKey(key); setApiKey(""); setManualCred(""); setErrorMsg(null); }}
                className="cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium text-zinc-400 hover:text-foreground aria-pressed:bg-elevated aria-pressed:text-accent">
                {key ? "API key" : "Subscription"}
              </button>
            ))}
          </div>
        )}
        {!useKey || prov === "grok-build" ? (
          <SubscriptionLogin key={prov} provider={prov} disabled={isBusy} onConnected={(message) => {
            setSuccessMsg(message);
            closeConnectPanel();
            void refreshStatus();
          }} />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <p className="leading-relaxed text-zinc-400">{providers[prov].keyHint}</p>
              <a
                href={providers[prov].keyUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-accent hover:underline"
              >
                <span>{providers[prov].keyLink}</span>
                <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </div>
            <form className="flex gap-2" onSubmit={(event) => {
              event.preventDefault();
              void handleSaveApiKey(prov);
            }}>
              <input
                type="password"
                aria-label={`${providers[prov].name} API key`}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={providers[prov].keyPlaceholder}
                autoComplete="off"
                className="min-w-0 flex-1 rounded-md border border-line bg-panel px-3 py-2 font-mono text-xs text-foreground placeholder:text-zinc-500"
              />
              <button
                type="submit"
                disabled={isBusy || !apiKey.trim()}
                className="cw-button cw-button-primary text-xs"
              >
                {isBusy ? "Connecting..." : "Connect"}
              </button>
            </form>
          </div>
        )}

        {prov === "grok-build" && statuses[prov]?.configured && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <p className="text-xs text-zinc-400">Disconnect to stop using this account for future turns.</p>
            <button type="button" disabled={isBusy} className="cw-button cw-button-secondary text-xs text-rose-300"
              onClick={handleDisconnectGrok}>Disconnect Grok Build</button>
          </div>
        )}

        {!useKey && prov === "codex" && (
          <div className="border-t border-line pt-3">
            <button
              type="button"
              onClick={() => setShowManualPaste(!showManualPaste)}
              aria-expanded={showManualPaste}
              className="flex w-full cursor-pointer items-center justify-between gap-2 py-1 text-left text-xs text-zinc-400 hover:text-foreground"
            >
              <span>Paste session credentials</span>
              <ChevronDown aria-hidden="true" className={`size-3.5 shrink-0 ${showManualPaste ? "rotate-180" : ""}`} />
            </button>

            {showManualPaste && (
              <div className="mt-3 space-y-2.5">
                <label htmlFor="settings-session-json" className="block text-xs font-medium text-zinc-300">Session JSON (~/.codex/auth.json)</label>
                <textarea
                  id="settings-session-json"
                  rows={3}
                  value={manualCred}
                  onChange={(e) => setManualCred(e.target.value)}
                  placeholder="Paste ~/.codex/auth.json content..."
                  className="w-full resize-y rounded-md border border-line bg-panel px-3 py-2 font-mono text-xs leading-relaxed text-foreground placeholder:text-zinc-500"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleSaveManual}
                    disabled={isBusy || !manualCred.trim()}
                    className="cw-button cw-button-secondary text-xs"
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
    const isOpen = connectingProvider === prov;
    const action = isOpen ? "Close" : isConnected ? "Update" : "Connect";

    return (
      <li key={prov}>
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 px-3 py-3.5 sm:gap-3 sm:px-4">
          <ProviderIcon provider={prov} size={18} />
          <div className="min-w-0 space-y-1">
            <h4 className="text-sm leading-tight font-medium text-foreground">{meta.name}</h4>
            {providerStatus(prov)}
          </div>
          <button
            type="button"
            aria-label={`${action} ${meta.name}`}
            aria-expanded={isOpen}
            aria-controls={isOpen ? `settings-provider-${prov}` : undefined}
            disabled={isBusy}
            onClick={() => (isOpen ? closeConnectPanel() : openConnectPanel(prov))}
            className="cw-button cw-button-secondary min-w-16 text-xs"
          >
            {action}
          </button>
        </div>
        {isOpen && renderConnectPanel(prov)}
      </li>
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
      className="cw-settings-dialog inset-0 m-auto overflow-hidden rounded-xl border border-line bg-background p-0 text-foreground shadow-xl backdrop:bg-black/70"
    >
      <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
        <header className="flex items-center justify-between border-b border-line bg-panel px-4 py-2.5 sm:px-5">
          <h2 id="settings-modal-title" className="text-sm font-semibold text-foreground">Settings</h2>
          <button type="button" onClick={onClose} aria-label="Close settings" className="cw-icon-button">
            <X aria-hidden="true" size={16} />
          </button>
        </header>

        <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] sm:grid-cols-[10.75rem_minmax(0,1fr)] sm:grid-rows-[minmax(0,1fr)]">
          <nav aria-label="Settings sections" className="grid grid-cols-5 gap-1 border-b border-line bg-panel p-2 sm:flex sm:flex-col sm:border-r sm:border-b-0 sm:p-3">
            {settingsTabs.map((id) => {
              const { title, icon: Icon } = settingsSections[id];
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  aria-pressed={tab === id}
                  aria-label={title}
                  aria-controls="settings-content"
                  className="cw-settings-nav"
                >
                  <Icon aria-hidden="true" size={15} strokeWidth={1.7} className="shrink-0" />
                  <span className="hidden sm:inline">{title}</span>
                  <span className="sm:hidden">{id === "repositories" ? "Repos" : id === "mcp" ? "MCP" : title}</span>
                </button>
              );
            })}
          </nav>

          <section id="settings-content" aria-labelledby="settings-section-title" className="flex min-h-0 min-w-0 flex-col">
            <div className="min-h-24 shrink-0 border-b border-line px-4 pt-4 pb-3 sm:px-6 sm:pt-5 sm:pb-4">
              <h3 id="settings-section-title" className="text-lg leading-tight font-semibold tracking-tight text-foreground">{section.title}</h3>
              <p className="mt-1.5 max-w-[57ch] text-xs leading-relaxed text-zinc-400">{section.description}</p>
            </div>

            <div key={tab} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
              <div className="px-4 py-4 sm:px-6 sm:py-5">
                {tab === "account" && (
                  <div className="cw-settings-list">
                    <div className="flex items-center gap-3 p-4">
                      {currentUser.avatarUrl ? (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img src={currentUser.avatarUrl} alt="" className="size-9 shrink-0 rounded-full object-cover" />
                      ) : (
                        <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full border border-line bg-elevated text-sm font-semibold text-accent">
                          {currentUser.username[0]?.toUpperCase() || "U"}
                        </span>
                      )}
                      <div className="min-w-0">
                        <h4 className="break-words text-sm font-medium text-foreground">{currentUser.username}</h4>
                        <p className="mt-0.5 break-words text-xs text-zinc-400">{currentUser.email}</p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                      <div className="min-w-0">
                        <h4 className="text-sm font-medium text-foreground">Browser session</h4>
                        <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">Your tasks and provider connections are saved when you sign out.</p>
                      </div>
                      <button type="button" onClick={handleSignOutClick} disabled={isSigningOut} className="cw-button cw-button-secondary text-xs">
                        {isSigningOut ? "Signing out…" : "Sign out"}
                      </button>
                    </div>
                    <DeviceNotifications />
                  </div>
                )}
                {tab === "repositories" && (
                  <RepositorySettings userId={currentUser.id} onRepositoriesChange={onRepositoriesChange} />
                )}
                {tab === "provider" && (
                  <div className="space-y-4">
                    {successMsg && <p role="status" className="rounded-lg border border-line bg-panel p-3 text-xs text-accent">{successMsg}</p>}
                    <ul aria-label="Model providers" className="cw-settings-list">
                      {ConnectedProviderSchema.options.map(providerRow)}
                      <li className="flex items-center gap-3 border-t border-line px-4 py-3">
                        <ProviderIcon provider="antigravity" size={18} />
                        <div>
                          <p className="text-sm font-medium text-zinc-100">Google Antigravity</p>
                          <p className="text-xs text-zinc-400">Sign in with Google when each Antigravity task starts.</p>
                        </div>
                      </li>
                    </ul>
                  </div>
                )}
                {tab === "skills" && <SkillSettings />}
                {tab === "mcp" && <McpSettings />}
              </div>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}
