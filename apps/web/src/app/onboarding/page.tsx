"use client";

import { Brand, SiteHeader } from "../../components/Brand";
import { ProviderIcon } from "../../components/ProviderIcon";
import { useEffect, useState, useCallback, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { DEFAULT_CLAUDE_MODEL } from "@cloud-worker/shared";
import type {
  Harness,
  UserPublicProfile,
  GitHubInstallation,
  GitHubRepository,
} from "@cloud-worker/shared";
import {
  getCurrentUser,
  fetchGitHubStatus,
  fetchGitHubInstallations,
  fetchGitHubRepositories,
  linkGitHubInstallation,
  saveUserCredentials,
  updateOnboarding,
  startProviderLoginFlow,
  fetchProviderFlowStatus,
  cancelProviderLoginFlow,
  type ProviderAuthFlow,
} from "../../lib/api";
import {
  Terminal,
  GitPullRequest,
  Check,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Loader2,
  RefreshCw,
  AlertCircle,
  Server,
  Copy,
  ExternalLink,
} from "lucide-react";

function GitHubIcon({ className = "w-4 h-4" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
      />
    </svg>
  );
}

type Step = 1 | 2 | 3;

export default function OnboardingPage() {
  return (
    <Suspense
      fallback={
        <div suppressHydrationWarning className="flex min-h-screen w-full items-center justify-center bg-[#07080a] text-zinc-100">
          <div suppressHydrationWarning className="flex items-center gap-3 text-sm text-zinc-400">
            <Loader2 className="h-4 w-4 animate-spin text-blue-400" />
            <span>Loading walkthrough...</span>
          </div>
        </div>
      }
    >
      <OnboardingWizard />
    </Suspense>
  );
}

function OnboardingWizard() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [currentUser, setCurrentUser] = useState<UserPublicProfile | null>(null);
  const [loadingUser, setLoadingUser] = useState(true);
  const [currentStep, setCurrentStep] = useState<Step>(1);

  // Step 2 state: GitHub
  const [installations, setInstallations] = useState<GitHubInstallation[]>([]);
  const [repositories, setRepositories] = useState<GitHubRepository[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [installUrl, setInstallUrl] = useState<string>("https://github.com/apps/cloud-worker-app/installations/new");
  const [justLinked, setJustLinked] = useState(false);

  // Step 3 state: Agent Credentials
  const [selectedProvider, setSelectedProvider] = useState<Harness>("codex");
  const [codexAuthMode, setCodexAuthMode] = useState<"subscription" | "api_key">("subscription");
  const authMode = selectedProvider === "claude" ? "api_key" : codexAuthMode;
  const [credentialValue, setCredentialValue] = useState("");
  const [savingCredentials, setSavingCredentials] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [activeFlow, setActiveFlow] = useState<ProviderAuthFlow | null>(null);
  const [isStartingFlow, setIsStartingFlow] = useState(false);
  const [showManualPaste, setShowManualPaste] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const handleCopyCode = useCallback((code: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }
  }, []);

  // Finish onboarding and redirect to dashboard
  const finishOnboarding = useCallback(async () => {
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("cw_onboarding_step");
      } catch {}
    }
    try {
      await updateOnboarding({
        onboardingCompleted: true,
        defaultModel:
          selectedProvider === "claude"
            ? DEFAULT_CLAUDE_MODEL
            : selectedProvider === "antigravity"
              ? "antigravity"
              : "codex",
        defaultAuthMode: selectedProvider === "antigravity" ? undefined : authMode,
      });
    } catch (err) {
      console.warn("Failed to mark onboarding completed:", err);
    }
    router.push("/");
  }, [selectedProvider, authMode, router]);

  // Step navigator with URL and localStorage sync
  const goToStep = useCallback((step: Step) => {
    setCurrentStep(step);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("cw_onboarding_step", String(step));
        const url = new URL(window.location.href);
        url.searchParams.set("step", String(step));
        window.history.replaceState(null, "", url.toString());
      } catch (e) {
        console.warn("Failed to persist onboarding step:", e);
      }
    }
  }, []);

  // Load GitHub App info and repositories
  const refreshGitHubState = useCallback(async () => {
    setLoadingRepos(true);
    try {
      const [insts, repos, status] = await Promise.all([
        fetchGitHubInstallations().catch(() => []),
        fetchGitHubRepositories().catch(() => []),
        fetchGitHubStatus().catch(() => null),
      ]);
      setInstallations(insts);
      setRepositories(repos);
      if (status?.installUrl) {
        setInstallUrl(status.installUrl);
      }
    } finally {
      setLoadingRepos(false);
    }
  }, []);

  // Load current user and initial state
  useEffect(() => {
    let ignore = false;
    async function loadInitialData() {
      try {
        const stepParam = searchParams.get("step");
        const installationId = searchParams.get("installation_id");
        const setupAction = searchParams.get("setup_action");

        let initialStep: Step = 1;
        if (installationId || setupAction) {
          initialStep = 2;
        } else if (stepParam && ["1", "2", "3"].includes(stepParam)) {
          initialStep = parseInt(stepParam, 10) as Step;
        } else if (typeof window !== "undefined") {
          const saved = localStorage.getItem("cw_onboarding_step");
          if (saved && ["1", "2", "3"].includes(saved)) {
            initialStep = parseInt(saved, 10) as Step;
          }
        }

        const user = await getCurrentUser();
        if (!ignore) {
          if (!user) {
            router.replace("/login");
            return;
          }
          if (user.onboardingCompleted && (installationId || setupAction)) {
            const id = Number(installationId);
            if (Number.isSafeInteger(id) && id > 0) await linkGitHubInstallation(id);
            if (!ignore) router.replace("/?settings=repositories");
            return;
          }

          setCurrentUser(user);
          if (user.defaultModel === "antigravity") {
            setSelectedProvider("antigravity");
          } else if (user.defaultModel?.includes("claude")) {
            setSelectedProvider("claude");
          } else if (user.defaultAuthMode) {
            setCodexAuthMode(user.defaultAuthMode);
          }

          setCurrentStep(initialStep);
          if (typeof window !== "undefined") {
            try {
              localStorage.setItem("cw_onboarding_step", String(initialStep));
            } catch {}
          }

          if (installationId) {
            const parsedId = parseInt(installationId, 10);
            if (!isNaN(parsedId)) {
              linkGitHubInstallation(parsedId).then((ok) => {
                if (!ignore && ok) {
                  setJustLinked(true);
                  refreshGitHubState();
                }
              });
            }
          }
        }
      } catch (err) {
        if (!ignore) {
          console.error("Failed to load user in onboarding:", err);
          router.replace("/login");
        }
      } finally {
        if (!ignore) {
          setLoadingUser(false);
        }
      }
    }

    loadInitialData();
    return () => {
      ignore = true;
    };
  }, [router, searchParams, refreshGitHubState]);

  // Auto-refresh repositories when transitioning to step 2+
  useEffect(() => {
    if (currentStep < 2) return;
    void Promise.resolve().then(refreshGitHubState);
  }, [currentStep, refreshGitHubState]);

  // Window focus listener: auto-refresh repositories if user returned from installing GitHub App
  useEffect(() => {
    const handleFocus = () => {
      if (currentStep >= 2) {
        refreshGitHubState();
      }
    };

    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [currentStep, refreshGitHubState]);

  // Polling for active onboarding login flow
  useEffect(() => {
    if (!activeFlow || activeFlow.phase === "succeeded" || activeFlow.phase === "failed" || activeFlow.phase === "cancelled") {
      return;
    }

    const flowId = activeFlow.id;
    let ignore = false;
    const interval = setInterval(async () => {
      try {
        const { flow } = await fetchProviderFlowStatus(flowId);
        if (ignore) return;
        setActiveFlow(flow);
        if (flow.phase === "succeeded") {
          clearInterval(interval);
          await finishOnboarding();
        } else if (flow.phase === "failed") {
          clearInterval(interval);
          setCredentialError(flow.error || "Authentication failed or timed out.");
        }
      } catch {
        // Ignore polling errors
      }
    }, 2000);

    return () => {
      ignore = true;
      clearInterval(interval);
    };
  }, [activeFlow, finishOnboarding]);

  const handleStartSignIn = async () => {
    setCredentialError(null);
    setIsStartingFlow(true);
    try {
      const { flow } = await startProviderLoginFlow("codex");
      setActiveFlow(flow);
      if (flow.authorizationUrl && typeof window !== "undefined") {
        window.open(flow.authorizationUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setCredentialError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStartingFlow(false);
    }
  };

  const handleCancelFlow = async () => {
    if (!activeFlow) return;
    setActiveFlow(null);
    try {
      await cancelProviderLoginFlow(activeFlow.id);
    } catch {
      // The server also expires pending flows.
    }
  };

  const selectProvider = (provider: Harness) => {
    if (provider === selectedProvider) return;
    setSelectedProvider(provider);
    setCredentialValue("");
    setCredentialError(null);
    void handleCancelFlow();
  };

  // Handle saving credentials in Step 3
  const handleSaveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    setCredentialError(null);

    if (selectedProvider === "antigravity") {
      setSavingCredentials(true);
      try {
        await finishOnboarding();
      } finally {
        setSavingCredentials(false);
      }
      return;
    }

    if (!credentialValue.trim()) {
      setCredentialError(authMode === "api_key" ? "Enter your API key." : "Enter your session JSON.");
      return;
    }

    setSavingCredentials(true);
    try {
      const credential = credentialValue.trim();
      await saveUserCredentials(selectedProvider === "claude"
        ? { provider: "claude", authMode: "api_key", credential }
        : { provider: "codex", authMode: codexAuthMode, credential });
      await finishOnboarding();
    } catch (err) {
      setCredentialError(err instanceof Error ? err.message : "Failed to save credentials.");
    } finally {
      setSavingCredentials(false);
    }
  };

  if (loadingUser) {
    return (
      <div suppressHydrationWarning className="flex min-h-screen w-full items-center justify-center bg-[#07080a] text-zinc-100">
        <div suppressHydrationWarning className="flex items-center gap-3 text-sm text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin text-blue-400" />
          <span>Loading walkthrough...</span>
        </div>
      </div>
    );
  }

  const stepsMeta = [
    { num: 1 as Step, title: "Overview" },
    { num: 2 as Step, title: "GitHub App" },
    { num: 3 as Step, title: "Credentials" },
  ];

  return (
    <div suppressHydrationWarning className="flex min-h-dvh w-full flex-col bg-background text-zinc-100">
      <SiteHeader>
        <Brand />

        {currentUser && (
          <div className="flex items-center gap-2 text-xs text-zinc-400">
            <span>Signed in as</span>
            <span className="font-mono text-zinc-200">{currentUser.username}</span>
          </div>
        )}
      </SiteHeader>

      {/* Main Wizard Container */}
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 py-8 sm:px-6 sm:py-12">
        {/* Step Progress Bar */}
        <nav aria-label="Setup progress" className="mb-8">
          <ol className="grid grid-cols-3 gap-2 border-b border-zinc-900 pb-4">
            {stepsMeta.map((s) => {
              const isActive = s.num === currentStep;
              const isPast = s.num < currentStep;
              return (
                <li key={s.num} className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (isPast) goToStep(s.num);
                    }}
                    disabled={!isPast}
                    aria-current={isActive ? "step" : undefined}
                    className={`flex items-center gap-2 text-left transition-colors ${
                      isPast ? "cursor-pointer hover:text-zinc-200" : "cursor-default"
                    }`}
                  >
                    <span
                      className={`flex h-6 w-6 items-center justify-center rounded-md text-xs font-mono font-medium ${
                        isActive
                          ? "bg-blue-500/20 text-blue-400 border border-blue-500/40"
                          : isPast
                          ? "bg-zinc-800 text-blue-400"
                          : "bg-zinc-900 text-zinc-600"
                      }`}
                    >
                      {isPast ? <Check className="h-3.5 w-3.5" /> : s.num}
                    </span>
                    <span
                      className={`text-xs font-medium ${
                        isActive
                          ? "text-zinc-100"
                          : isPast
                          ? "text-zinc-400"
                          : "text-zinc-600"
                      }`}
                    >
                      {s.title}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        {/* Step 1: Architecture Primer */}
        {currentStep === 1 && (
          <div className="space-y-6">
            <div className="space-y-1.5">
              <h1 className="text-3xl font-semibold tracking-[-0.04em] text-zinc-100">
                Set up your workspace
              </h1>
              <p className="text-xs text-zinc-400 max-w-xl">
                Connect a GitHub repository and an agent to start running tasks.
              </p>
            </div>

            {/* Architecture pipeline cards */}
            <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border border-line bg-line md:grid-cols-3">
              <div className="bg-panel p-4 space-y-2.5">
                <div className="flex size-7 items-center text-accent">
                  <Server className="h-3.5 w-3.5" />
                </div>
                <div>
                  <h2 className="text-xs font-semibold text-zinc-200">
                    Ephemeral microVMs
                  </h2>
                  <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                    Each task gets a private Linux environment with its own filesystem, shell, and network egress firewall.
                  </p>
                </div>
              </div>

              <div className="bg-panel p-4 space-y-2.5">
                <div className="flex size-7 items-center text-accent">
                  <Terminal className="h-3.5 w-3.5" />
                </div>
                <div>
                  <h2 className="text-xs font-semibold text-zinc-200">
                    CLI agent harnesses
                  </h2>
                  <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                    Runs Codex, Claude Agent, or Google Antigravity inside the VM using saved provider credentials or per-task Google sign-in.
                  </p>
                </div>
              </div>

              <div className="bg-panel p-4 space-y-2.5">
                <div className="flex size-7 items-center text-accent">
                  <GitPullRequest className="h-3.5 w-3.5" />
                </div>
                <div>
                  <h2 className="text-xs font-semibold text-zinc-200">
                    Live stream & pull request
                  </h2>
                  <p className="text-xs text-zinc-400 mt-1 leading-relaxed">
                    Inspect terminal logs and diffs in real time, then review the automated GitHub pull request.
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-3 pt-4 border-t border-zinc-900">
              <button
                type="button"
                onClick={() => goToStep(2)}
                className="cw-button cw-button-primary"
              >
                <span>Continue to GitHub setup</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Step 2: Connect GitHub App */}
        {currentStep === 2 && (
          <div className="space-y-6">
            <div className="space-y-2">
              <h1 className="text-2xl font-semibold tracking-tight text-zinc-100">
                Connect your GitHub repositories
              </h1>
              <p className="text-sm text-zinc-400 max-w-2xl leading-relaxed">
                Install the Cloud Worker GitHub App to grant access to repositories where you want agents to work. You can select specific repositories or all repositories.
              </p>
            </div>

            {justLinked && (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                <span>GitHub repository access granted and linked successfully.</span>
              </div>
            )}

            <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-6 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold text-zinc-200">
                    GitHub App installation
                  </h2>
                  <p className="text-xs text-zinc-400 leading-normal">
                    {installations.length > 0
                      ? `${installations.length} GitHub installation(s) linked to your account.`
                      : "No installations linked yet. Click the button to authorize Cloud Worker on GitHub."}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={refreshGitHubState}
                    disabled={loadingRepos}
                    className="p-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors cursor-pointer"
                    title="Refresh repositories"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingRepos ? "animate-spin" : ""}`} />
                  </button>

                  <a
                    href={`${installUrl}?state=${currentUser?.id || ""}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-medium text-black hover:bg-zinc-200 transition-colors cursor-pointer"
                  >
                    <GitHubIcon className="h-3.5 w-3.5" />
                    <span>Install Cloud Worker on GitHub</span>
                  </a>
                </div>
              </div>

              {/* Repositories display */}
              {loadingRepos ? (
                <div className="flex items-center justify-center p-8 text-xs text-zinc-500">
                  <Loader2 className="h-4 w-4 animate-spin mr-2 text-blue-400" />
                  <span>Checking connected repositories...</span>
                </div>
              ) : repositories.length > 0 ? (
                <div className="space-y-2 pt-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-zinc-300">
                      Connected repositories ({repositories.length})
                    </span>
                    <span className="text-[11px] text-blue-400 flex items-center gap-1 font-mono">
                      <Check className="h-3 w-3" /> Ready
                    </span>
                  </div>
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2 divide-y divide-zinc-800/50">
                    {repositories.map((r) => (
                      <div key={r.id} className="py-2 px-3 flex items-center justify-between text-xs">
                        <span className="font-mono text-zinc-200">{r.fullName}</span>
                        <span className="text-[11px] text-zinc-500 font-mono">
                          branch: {r.defaultBranch || "main"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-xs text-zinc-500 space-y-1">
                  <p>No repositories connected yet.</p>
                  <p className="text-[11px] text-zinc-600">
                    You can install the GitHub App now, or proceed and enter repository paths manually.
                  </p>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between pt-4 border-t border-zinc-900">
              <button
                type="button"
                onClick={() => goToStep(1)}
                className="rounded-lg px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors cursor-pointer"
              >
                Back
              </button>

              <div className="flex items-center gap-3">
                {repositories.length === 0 && (
                  <button
                    type="button"
                    onClick={() => goToStep(3)}
                    className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                  >
                    Skip repository linking for now
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => goToStep(3)}
                  className="cw-button cw-button-primary"
                >
                  <span>Continue to agent credentials</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Step 3: Default Agent & Credentials */}
        {currentStep === 3 && (
          <div className="space-y-6">
            <div className="space-y-2">
              <h1 className="text-2xl font-semibold tracking-tight text-zinc-100">
                Configure your default agent and credentials
              </h1>
              <p className="text-sm text-zinc-400 max-w-2xl leading-relaxed">
                Connect Codex or Claude Agent with saved credentials, or select Google Antigravity and sign in to Google for each task.
              </p>
            </div>

            <form onSubmit={handleSaveCredentials} className="space-y-6">
              {credentialError && (
                <div className="flex items-center gap-2 rounded-lg border border-rose-900/60 bg-rose-950/40 p-3 text-xs text-rose-300">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{credentialError}</span>
                </div>
              )}

              {/* Provider Selection */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <button
                  type="button"
                  onClick={() => selectProvider("codex")}
                  disabled={isStartingFlow}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    selectedProvider === "codex"
                      ? "border-blue-500/80 bg-zinc-900/90 shadow-xs"
                      : "border-zinc-800 bg-zinc-950 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                      <ProviderIcon provider="codex" size={20} />
                      OpenAI Codex CLI
                    </span>
                    {selectedProvider === "codex" && (
                      <span className="h-2 w-2 rounded-full bg-blue-400" />
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Runs tasks with the Codex CLI. Works with ChatGPT Plus, Pro, and Team plans.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => selectProvider("claude")}
                  disabled={isStartingFlow}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    selectedProvider === "claude"
                      ? "border-blue-500/80 bg-zinc-900/90 shadow-xs"
                      : "border-zinc-800 bg-zinc-950 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                      <ProviderIcon provider="claude" size={20} />
                      Claude Agent
                    </span>
                    {selectedProvider === "claude" && (
                      <span className="h-2 w-2 rounded-full bg-blue-400" />
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Runs tasks with the Claude Agent SDK and bills usage to your Claude Console account.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => selectProvider("antigravity")}
                  disabled={isStartingFlow}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    selectedProvider === "antigravity"
                      ? "border-blue-500/80 bg-zinc-900/90 shadow-xs"
                      : "border-zinc-800 bg-zinc-950 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                      <ProviderIcon provider="antigravity" size={20} />
                      Google Antigravity
                    </span>
                    {selectedProvider === "antigravity" && (
                      <span className="h-2 w-2 rounded-full bg-blue-400" />
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Uses your Google account without saving keys here. Sign in again each time you start an Antigravity task.
                  </p>
                </button>
              </div>

              {selectedProvider !== "antigravity" && (
                <p className="text-xs text-zinc-400">
                  Choosing <span className="text-zinc-200 font-medium">Google Antigravity</span> on any task later requires signing in to Google for each new task.
                </p>
              )}

              {/* Auth Mode Toggle */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-5 space-y-4">
                {selectedProvider === "antigravity" ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold text-zinc-200">
                        Per-task Google sign-in
                      </h2>
                      <span className="text-[11px] font-mono text-blue-400">
                        No saved credentials
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Antigravity does not store credentials during onboarding. Every time you select Antigravity for a task, you will open a Google sign-in link and paste the one-time code to authorize that sandbox.
                    </p>
                    <p className="text-[11px] text-zinc-500 leading-relaxed">
                      Tasks use your personal Antigravity quota, and Google may ask you to verify your account before running a turn.
                    </p>
                  </div>
                ) : (<>
                {selectedProvider === "codex" && (
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-xs font-semibold text-zinc-200">
                      Authentication style
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Sign in with your subscription, or paste an API key.
                    </p>
                  </div>

                  <div className="flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setCodexAuthMode("subscription")}
                      className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                        authMode === "subscription"
                          ? "bg-zinc-800 text-zinc-100 shadow-xs"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Subscription session
                    </button>
                    <button
                      type="button"
                      onClick={() => setCodexAuthMode("api_key")}
                      className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                        authMode === "api_key"
                          ? "bg-zinc-800 text-zinc-100 shadow-xs"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      API key
                    </button>
                  </div>
                </div>
                )}

                {authMode === "subscription" ? (
                  <div className="space-y-4 pt-2">
                    {/* 2. Interactive Browser Sign-In Card */}
                    {!activeFlow ? (
                      <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-3">
                        <span className="text-xs font-semibold text-zinc-200">
                          Browser Sign-In Flow
                        </span>
                        <p className="text-xs text-zinc-400 leading-relaxed">
                          Opens the OpenAI sign-in page. Approve there and this page continues on its own.
                        </p>
                        <button
                          type="button"
                          onClick={handleStartSignIn}
                          disabled={isStartingFlow}
                          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white text-zinc-900 text-xs font-semibold cursor-pointer transition-colors shadow-xs disabled:opacity-50"
                        >
                          {isStartingFlow ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              <span>Initiating sign-in...</span>
                            </>
                          ) : (
                            <>
                              <ExternalLink className="h-3.5 w-3.5" />
                              <span>Sign in with ChatGPT</span>
                            </>
                          )}
                        </button>
                      </div>
                    ) : (
                      /* Active Flow Progress Card */
                      <div className="rounded-xl border border-blue-500/40 bg-zinc-900/90 p-4 space-y-3 shadow-lg">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <Loader2 className="h-4 w-4 text-blue-400 animate-spin" />
                            <span className="text-xs font-semibold text-zinc-200">
                              {activeFlow.phase === "waiting_for_user" ? "Waiting for authorization" : "Connecting..."}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={handleCancelFlow}
                            className="text-[11px] text-zinc-400 hover:text-zinc-200 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>

                        {activeFlow.userCode && (
                          <div className="p-3 bg-black/60 rounded-lg border border-zinc-800 space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-medium text-zinc-400">One-time confirmation code</span>
                              <button
                                type="button"
                                onClick={() => handleCopyCode(activeFlow.userCode!)}
                                className="flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 cursor-pointer"
                              >
                                {copiedCode ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                                <span>{copiedCode ? "Copied" : "Copy code"}</span>
                              </button>
                            </div>
                            <div className="text-center font-mono text-xl tracking-widest text-blue-300 font-bold py-1 bg-zinc-900/80 rounded border border-blue-500/20">
                              {activeFlow.userCode}
                            </div>
                          </div>
                        )}

                        {activeFlow.authorizationUrl && (
                          <div className="flex items-center gap-2">
                            <a
                              href={activeFlow.authorizationUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="flex-1 flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors cursor-pointer shadow-xs shadow-blue-500/20"
                            >
                              <span>Open Authorization Page</span>
                              <ExternalLink className="h-3.5 w-3.5" />
                            </a>
                          </div>
                        )}

                        <p className="text-[11px] text-zinc-400 text-center">
                          Open the link, enter the code, and approve. This page continues on its own.
                        </p>
                      </div>
                    )}

                    {/* 3. Collapsible Manual Paste Fallback */}
                    <div className="pt-2 border-t border-zinc-800/60">
                      <button
                        type="button"
                        onClick={() => setShowManualPaste(!showManualPaste)}
                        className="flex items-center justify-between w-full text-xs text-zinc-400 hover:text-zinc-200 transition-colors py-1 cursor-pointer"
                      >
                        <span>Or paste session token / JSON manually</span>
                        {showManualPaste ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      </button>

                      {showManualPaste && (
                        <div className="mt-3 space-y-3">
                          <div className="flex items-center justify-between mb-1.5">
                            <label htmlFor="auth-json-input" className="text-xs font-medium text-zinc-300">
                              Session JSON (~/.codex/auth.json)
                            </label>
                            <span className="text-[11px] font-mono text-zinc-500">
                              JSON
                            </span>
                          </div>
                          <textarea
                            id="auth-json-input"
                            rows={3}
                            value={credentialValue}
                            onChange={(e) => setCredentialValue(e.target.value)}
                            placeholder="Paste contents of ~/.codex/auth.json..."
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-mono text-zinc-200 placeholder-zinc-500 focus:border-blue-500 focus:outline-hidden resize-none leading-relaxed"
                          />
                          <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 space-y-1.5">
                            <p className="text-xs font-medium text-zinc-300">
                              Don&apos;t have the CLI installed? Get the credential in three steps:
                            </p>
                              <ol className="list-decimal list-inside text-[11px] text-zinc-400 leading-relaxed space-y-1">
                                <li>
                                  Install the CLI: <code className="font-mono text-zinc-300">npm install -g @openai/codex</code>
                                </li>
                                <li>
                                  Run <code className="font-mono text-zinc-300">codex login</code> and sign in with your ChatGPT account in the browser it opens
                                </li>
                                <li>
                                  Open the file it created, copy all of it, and paste it in the box above:
                                  <div className="font-mono text-zinc-500 mt-0.5">{"Windows: C:\\Users\\<name>\\.codex\\auth.json"}</div>
                                  <div className="font-mono text-zinc-500">macOS / Linux: ~/.codex/auth.json</div>
                                </li>
                              </ol>
                            <p className="text-[11px] text-zinc-500">Both commands need Node.js installed first (nodejs.org).</p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3 pt-2">
                    <div className="flex items-center justify-between">
                      <label htmlFor="api-key-input" className="block text-xs font-medium text-zinc-300">
                        {selectedProvider === "codex" ? "OpenAI API Key" : "Anthropic API Key"}
                      </label>
                      <a
                        href={
                          selectedProvider === "codex"
                            ? "https://platform.openai.com/api-keys"
                            : "https://platform.claude.com/settings/keys"
                        }
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 transition-colors"
                      >
                        <span>Get key</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                    <input
                      id="api-key-input"
                      type="password"
                      value={credentialValue}
                      onChange={(e) => setCredentialValue(e.target.value)}
                      placeholder={selectedProvider === "codex" ? "sk-proj-..." : "sk-ant-api03-..."}
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-mono text-zinc-200 placeholder-zinc-500 focus:border-blue-500 focus:outline-hidden"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Pay-per-use key, billed to that {selectedProvider === "codex" ? "OpenAI" : "Anthropic"} account.
                    </p>
                  </div>
                )}
                </>)}
              </div>

              <div className="flex items-center justify-between pt-4 border-t border-zinc-900">
                <button
                  type="button"
                  onClick={() => goToStep(2)}
                  className="rounded-lg px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 transition-colors cursor-pointer"
                >
                  Back
                </button>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={finishOnboarding}
                    className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors cursor-pointer"
                  >
                    Configure credentials later
                  </button>
                  <button
                    type="submit"
                    disabled={savingCredentials || (selectedProvider !== "antigravity" && !credentialValue.trim())}
                    className="cw-button cw-button-primary"
                  >
                    {savingCredentials ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Saving credentials...</span>
                      </>
                    ) : (
                      <>
                        <span>Save and open workspace</span>
                        <Check className="h-3.5 w-3.5" />
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          </div>
        )}
      </main>

    </div>
  );
}
