"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import {
  AVAILABLE_MODELS,
  DEFAULT_CLAUDE_MODEL,
  getAvailableModels,
  resolveClaudeModel,
  type CreateTaskInput,
  type ReasoningEffort,
  type ModelOption,
} from "@cloud-worker/shared";
import {
  fetchGitHubBranches,
  fetchAvailableModels,
  fetchAuthStatus,
  type GitHubBranch,
} from "../lib/api";
import {
  ArrowUp,
  Lock,
  ChevronDown,
  GitBranch,
  FolderGit2,
  Check,
  Search,
  Loader2,
  ArrowRight,
} from "lucide-react";
import { ProviderIcon } from "./ProviderIcon";

export interface InstalledRepoItem {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  installationId: number;
  private?: boolean;
}

export interface SelectedRepoRef {
  owner: string;
  repo: string;
  branch: string;
  installationId?: number;
}

interface T3TaskComposerProps {
  selectedRepo: SelectedRepoRef | null;
  availableRepos: InstalledRepoItem[];
  onSelectRepo: (repo: SelectedRepoRef) => void;
  onClearRepo?: () => void;
  onSubmit: (input: CreateTaskInput) => Promise<void>;
  isSubmitting: boolean;
  defaultModel?: string;
  defaultAuthMode?: string;
  onOpenRepositorySettings?: () => void;
}

export function T3TaskComposer({
  selectedRepo,
  availableRepos,
  onSelectRepo,
  onClearRepo,
  onSubmit,
  isSubmitting,
  defaultModel = "codex",
  defaultAuthMode = "subscription",
  onOpenRepositorySettings,
}: T3TaskComposerProps) {
  const [prompt, setPrompt] = useState("");

  // Harness & Model selection
  const [harness, setHarness] = useState<"codex" | "claude">(() => {
    return defaultModel.toLowerCase().includes("claude") ? "claude" : "codex";
  });
  const [harnessAuthMode, setHarnessAuthMode] = useState<"subscription" | "api_key">(() => {
    return defaultAuthMode === "api_key" ? "api_key" : "subscription";
  });
  const [harnessModels, setHarnessModels] = useState<ModelOption[]>(() => {
    const initialProvider = defaultModel.toLowerCase().includes("claude") ? "claude" : "codex";
    return getAvailableModels(initialProvider, initialProvider === "claude" || defaultAuthMode === "api_key");
  });
  const [selectedModelId, setSelectedModelId] = useState<string>(() => {
    const initialProvider = defaultModel.toLowerCase().includes("claude") ? "claude" : "codex";
    const available = getAvailableModels(initialProvider, initialProvider === "claude" || defaultAuthMode === "api_key");
    const found = available.find((m) => m.id === resolveClaudeModel(defaultModel));
    if (found) return found.id;
    return available[0]?.id || (initialProvider === "claude" ? DEFAULT_CLAUDE_MODEL : "codex");
  });
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("medium");

  // Keep harnessAuthMode in sync if defaultAuthMode prop updates
  const [prevDefaultAuthMode, setPrevDefaultAuthMode] = useState(defaultAuthMode);
  if (defaultAuthMode && defaultAuthMode !== prevDefaultAuthMode) {
    setPrevDefaultAuthMode(defaultAuthMode);
    setHarnessAuthMode(defaultAuthMode === "api_key" ? "api_key" : "subscription");
  }

  // Real Branches state
  const [branches, setBranches] = useState<GitHubBranch[]>([]);
  const [selectedBranch, setSelectedBranch] = useState<string>("main");
  const [isFetchingBranches, setIsFetchingBranches] = useState(false);
  const [branchSearch, setBranchSearch] = useState("");

  // Repo search for the prominent selection view
  const [repoSearch, setRepoSearch] = useState("");

  // Dropdown states
  const [isRepoPickerOpen, setIsRepoPickerOpen] = useState(false);
  const [isHarnessDropdownOpen, setIsHarnessDropdownOpen] = useState(false);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [isEffortPickerOpen, setIsEffortPickerOpen] = useState(false);
  const [isBranchPickerOpen, setIsBranchPickerOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const repoDropdownRef = useRef<HTMLDivElement>(null);
  const harnessDropdownRef = useRef<HTMLDivElement>(null);
  const modelDropdownRef = useRef<HTMLDivElement>(null);
  const effortDropdownRef = useRef<HTMLDivElement>(null);
  const branchDropdownRef = useRef<HTMLDivElement>(null);

  // Fetch models whenever harness or defaultAuthMode changes
  useEffect(() => {
    let ignore = false;
    async function loadModels() {
      try {
        const authStatus = await fetchAuthStatus(harness).catch(() => null);
        const currentMode = harness === "claude"
          ? "api_key"
          : authStatus?.authMode || (defaultAuthMode === "api_key" ? "api_key" : "subscription");
        if (!ignore && authStatus?.authMode) {
          setHarnessAuthMode(authStatus.authMode);
        }

        const fetched = await fetchAvailableModels(harness, currentMode);
        if (!ignore && fetched.length > 0) {
          setHarnessModels(fetched);
          // If current model not in fetched harness models, pick the first
          if (!fetched.some((m) => m.id === selectedModelId)) {
            setSelectedModelId(fetched[0].id);
            if (fetched[0].defaultEffort) {
              setReasoningEffort(fetched[0].defaultEffort);
            }
          }
        } else if (!ignore) {
          const hasApiKey = currentMode === "api_key";
          const fallback = getAvailableModels(harness, hasApiKey);
          setHarnessModels(fallback);
          if (!fallback.some((m) => m.id === selectedModelId)) {
            setSelectedModelId(fallback[0]?.id || (harness === "claude" ? DEFAULT_CLAUDE_MODEL : "codex"));
          }
        }
      } catch {
        if (!ignore) {
          const hasApiKey = harness === "claude" || harnessAuthMode === "api_key";
          const fallback = getAvailableModels(harness, hasApiKey);
          setHarnessModels(fallback);
        }
      }
    }
    loadModels();
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [harness, defaultAuthMode]);

  // Fetch real branches from GitHub whenever selectedRepo changes
  useEffect(() => {
    if (!selectedRepo) return;

    let ignore = false;

    async function loadBranches() {
      setIsFetchingBranches(true);
      try {
        const realBranches = await fetchGitHubBranches(
          selectedRepo!.owner,
          selectedRepo!.repo,
          selectedRepo!.installationId,
        );

        if (!ignore) {
          setBranches(realBranches);
          // If the current branch is not in the fetched branches, pick default
          const hasBranch = realBranches.some(
            (b) => b.name === selectedRepo!.branch,
          );
          if (hasBranch) {
            setSelectedBranch(selectedRepo!.branch);
          } else if (realBranches.length > 0) {
            setSelectedBranch(realBranches[0].name);
          } else {
            setSelectedBranch(selectedRepo!.branch || "main");
          }
        }
      } catch (err) {
        if (!ignore) {
          console.warn("Failed to load branches:", err);
          setSelectedBranch(selectedRepo!.branch || "main");
        }
      } finally {
        if (!ignore) {
          setIsFetchingBranches(false);
        }
      }
    }

    loadBranches();
    return () => {
      ignore = true;
    };
  }, [selectedRepo]);

  // Auto-resize textarea
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(
        Math.max(textareaRef.current.scrollHeight, 100),
        320,
      )}px`;
    }
  }, [prompt]);

  // Close dropdowns on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        repoDropdownRef.current &&
        !repoDropdownRef.current.contains(e.target as Node)
      ) {
        setIsRepoPickerOpen(false);
      }
      if (
        harnessDropdownRef.current &&
        !harnessDropdownRef.current.contains(e.target as Node)
      ) {
        setIsHarnessDropdownOpen(false);
      }
      if (
        modelDropdownRef.current &&
        !modelDropdownRef.current.contains(e.target as Node)
      ) {
        setIsModelPickerOpen(false);
      }
      if (
        effortDropdownRef.current &&
        !effortDropdownRef.current.contains(e.target as Node)
      ) {
        setIsEffortPickerOpen(false);
      }
      if (
        branchDropdownRef.current &&
        !branchDropdownRef.current.contains(e.target as Node)
      ) {
        setIsBranchPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const selectedModelObj = useMemo(() => {
    return (
      harnessModels.find((m) => m.id === selectedModelId) ||
      AVAILABLE_MODELS.find((m) => m.id === selectedModelId) ||
      harnessModels[0] ||
      AVAILABLE_MODELS[0]
    );
  }, [harnessModels, selectedModelId]);

  const filteredRepos = useMemo(() => {
    if (!repoSearch.trim()) return availableRepos;
    const q = repoSearch.toLowerCase().trim();
    return availableRepos.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.owner.toLowerCase().includes(q),
    );
  }, [availableRepos, repoSearch]);

  const filteredBranches = useMemo(() => {
    if (!branchSearch.trim()) return branches;
    const q = branchSearch.toLowerCase().trim();
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, branchSearch]);

  const handleSelectHarness = (newHarness: "codex" | "claude") => {
    setHarness(newHarness);
    setIsHarnessDropdownOpen(false);

    // Pick first available model for this harness
    const hasApiKey = newHarness === "claude" || harnessAuthMode === "api_key";
    const newModels = getAvailableModels(newHarness, hasApiKey);
    if (newModels.length > 0) {
      setHarnessModels(newModels);
      setSelectedModelId(newModels[0].id);
      if (newModels[0].defaultEffort) {
        setReasoningEffort(newModels[0].defaultEffort);
      }
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedRepo) return;
    if (!prompt.trim() || isSubmitting) return;

    await onSubmit({
      repo: {
        owner: selectedRepo.owner,
        repo: selectedRepo.repo,
        branch: selectedBranch || selectedRepo.branch || "main",
        installationId: selectedRepo.installationId,
      },
      prompt: prompt.trim(),
      model: selectedModelId,
      reasoningEffort: selectedModelObj.supportsReasoning ? reasoningEffort : undefined,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  // =========================================================================
  // VIEW 1: PROMINENT PROJECT SELECTOR (When no repository is selected)
  // =========================================================================
  if (!selectedRepo) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-12 sm:py-20 selection:bg-blue-500/20 selection:text-blue-300">
        <div className="w-full max-w-xl">
          <h1 className="text-3xl font-semibold tracking-[-0.04em] text-zinc-100 sm:text-4xl">
            Choose a repository
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-zinc-400">
            Pick a GitHub repository to start a new thread.
          </p>

          {/* Repo Selection Box */}
          <div className="mt-6 w-full rounded-xl border border-line bg-panel p-2 sm:p-3">
            {/* Search Input */}
            <div className="relative mb-3">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
              <input
                type="text"
                value={repoSearch}
                onChange={(e) => setRepoSearch(e.target.value)}
                aria-label="Search repositories"
                placeholder="Search repositories"
                className="w-full rounded-lg border border-line bg-background py-2 pl-9 pr-4 text-xs sm:text-sm text-zinc-200 placeholder-zinc-500 focus:border-blue-500 focus:outline-hidden transition-colors"
                autoFocus
              />
            </div>

            {/* Repository List */}
            <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
              {filteredRepos.length > 0 ? (
                filteredRepos.map((repo) => (
                  <button
                    key={repo.id}
                    type="button"
                    onClick={() => {
                      onSelectRepo({
                        owner: repo.owner,
                        repo: repo.name,
                        branch: repo.defaultBranch || "main",
                        installationId: repo.installationId,
                      });
                      setSelectedBranch(repo.defaultBranch || "main");
                    }}
                    className="group flex w-full items-center justify-between gap-2 rounded-lg p-2 text-left transition-colors hover:bg-elevated cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-8 w-8 items-center justify-center rounded-md bg-elevated text-accent shrink-0">
                        <FolderGit2 className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs sm:text-sm font-semibold text-zinc-200 group-hover:text-white truncate">
                            {repo.fullName}
                          </span>
                          {repo.private ? (
                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[9px] font-mono text-zinc-400">
                              Private
                            </span>
                          ) : (
                            <span className="rounded bg-zinc-800/60 px-1.5 py-0.5 text-[9px] font-mono text-zinc-500">
                              Public
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-zinc-500 font-mono mt-0.5">
                          <GitBranch className="h-3 w-3 text-zinc-600" />
                          <span>{repo.defaultBranch || "main"}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 text-xs text-blue-400 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                      <span>Select</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </div>
                  </button>
                ))
              ) : (
                <div className="py-8 text-center text-xs text-zinc-500 space-y-2">
                  <p>{availableRepos.length ? "No repositories match your search." : "No GitHub repositories connected."}</p>
                  {availableRepos.length === 0 && onOpenRepositorySettings && (
                    <button
                      type="button"
                      onClick={onOpenRepositorySettings}
                      className="inline-flex items-center gap-1.5 text-xs text-blue-400 hover:text-blue-300 font-medium cursor-pointer"
                    >
                      <span>Connect GitHub repositories</span>
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // VIEW 2: T3 CODE COMPOSER (When a repository IS selected)
  // =========================================================================
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-8 sm:py-16 selection:bg-blue-500/20 selection:text-blue-300">
      <div className="w-full max-w-2xl">
        <h1 className="text-3xl font-semibold tracking-[-0.04em] text-zinc-100 sm:text-4xl">New thread</h1>
        <div className="relative mt-3 mb-6 flex max-w-full flex-wrap items-center gap-2" ref={repoDropdownRef}>
          <button
            type="button"
            onClick={() => setIsRepoPickerOpen(!isRepoPickerOpen)}
            aria-expanded={isRepoPickerOpen}
            aria-label="Switch repository"
            className="cw-button cw-button-secondary max-w-full"
          >
            <FolderGit2 size={15} className="shrink-0 text-accent" />
            <span className="truncate">{selectedRepo.owner}/{selectedRepo.repo}</span>
            <ChevronDown size={14} className="shrink-0 text-zinc-500" />
          </button>
          {onClearRepo && (
            <button type="button" onClick={onClearRepo} className="cw-button text-zinc-400 hover:text-zinc-100">
              Browse repositories
            </button>
          )}
          {/* Repo Selection Dropdown */}
          {isRepoPickerOpen && (
            <div className="absolute left-0 top-full mt-2 w-full max-w-xs rounded-lg border border-line bg-panel p-2 shadow-xl z-30 text-left">
              <div className="px-2 py-1 text-xs font-medium text-zinc-400">
                Connected repositories
              </div>
              <div className="max-h-56 overflow-y-auto space-y-1 py-1">
                {availableRepos.map((r) => {
                  const isSelected =
                    r.owner.toLowerCase() === selectedRepo.owner.toLowerCase() &&
                    r.name.toLowerCase() === selectedRepo.repo.toLowerCase();

                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => {
                        onSelectRepo({
                          owner: r.owner,
                          repo: r.name,
                          branch: r.defaultBranch || "main",
                          installationId: r.installationId,
                        });
                        setSelectedBranch(r.defaultBranch || "main");
                        setIsRepoPickerOpen(false);
                      }}
                      className={`flex w-full items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                        isSelected
                          ? "bg-[#181924] text-zinc-100 font-medium border border-blue-500/30"
                          : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                      }`}
                    >
                      <div className="flex items-center gap-2 truncate">
                        <FolderGit2 className="h-3.5 w-3.5 text-zinc-500 shrink-0" />
                        <span className="truncate">{r.fullName}</span>
                      </div>
                      {isSelected && <Check className="h-3.5 w-3.5 text-blue-400 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Central Composer Card (T3 Code style) */}
        <form
          onSubmit={handleSubmit}
          className="cw-composer relative w-full p-3 sm:p-4"
        >
          {/* Main Textarea */}
          <textarea
            ref={textareaRef}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            aria-label="Task prompt"
            placeholder="Describe what you want the agent to change…"
            rows={4}
            className="w-full resize-none bg-transparent text-sm sm:text-base text-zinc-100 placeholder-zinc-500 focus:outline-hidden leading-relaxed"
          />

          {/* Bottom Action Bar inside composer box */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#1a1b24] pt-3">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {/* Harness Selector (Codex vs Claude) */}
              <div className="sm:relative" ref={harnessDropdownRef}>
                <button
                  type="button"
                  onClick={() => setIsHarnessDropdownOpen(!isHarnessDropdownOpen)}
                  className="flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/6 transition-colors cursor-pointer"
                  title="Choose agent"
                  aria-expanded={isHarnessDropdownOpen}
                >
                  <ProviderIcon provider={harness} />
                  <span>{harness === "codex" ? "OpenAI Codex" : "Claude Agent"}</span>
                  <ChevronDown className="h-3 w-3 text-zinc-500" />
                </button>

                {isHarnessDropdownOpen && (
                  <div className="absolute inset-x-2 bottom-full mb-2 sm:right-auto sm:left-0 sm:w-48 rounded-xl border border-[#242634] bg-[#0d0e14] p-1.5 shadow-2xl z-30">
                    <div className="px-2 py-1 text-xs font-medium text-zinc-400">
                      Select Agent Harness
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSelectHarness("codex")}
                      className={`flex w-full items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                        harness === "codex"
                          ? "bg-[#181924] text-zinc-100 font-medium"
                          : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <ProviderIcon provider="codex" />
                        <span>OpenAI Codex</span>
                      </div>
                      {harness === "codex" && <Check className="h-3 w-3 text-blue-400" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSelectHarness("claude")}
                      className={`flex w-full items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                        harness === "claude"
                          ? "bg-[#181924] text-zinc-100 font-medium"
                          : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <ProviderIcon provider="claude" />
                        <span>Claude Agent</span>
                      </div>
                      {harness === "claude" && <Check className="h-3 w-3 text-blue-400" />}
                    </button>
                  </div>
                )}
              </div>

              {/* Model Pill (Filtered by selected harness) */}
              <div className="sm:relative" ref={modelDropdownRef}>
                <button
                  type="button"
                  onClick={() => setIsModelPickerOpen(!isModelPickerOpen)}
                  className="flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/6 transition-colors cursor-pointer"
                  title="Choose model"
                  aria-expanded={isModelPickerOpen}
                >
                  <span>{selectedModelObj.name}</span>
                  <ChevronDown className="h-3 w-3 text-zinc-500" />
                </button>

                {isModelPickerOpen && (
                  <div className="absolute inset-x-2 bottom-full mb-2 sm:right-auto sm:left-0 sm:w-64 rounded-xl border border-[#242634] bg-[#0d0e14] p-1.5 shadow-2xl z-30">
                    <div className="px-2 py-1 text-xs font-medium text-zinc-400">
                      {harness === "codex" ? "Codex Models" : "Claude Models"}
                    </div>
                    <div className="max-h-56 overflow-y-auto space-y-1">
                      {harnessModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setSelectedModelId(m.id);
                            if (m.defaultEffort) setReasoningEffort(m.defaultEffort);
                            setIsModelPickerOpen(false);
                          }}
                          className={`flex w-full items-center justify-between px-2.5 py-1.5 rounded-lg text-xs transition-colors cursor-pointer ${
                            m.id === selectedModelId
                              ? "bg-[#181924] text-zinc-100 font-medium"
                              : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                          }`}
                        >
                          <div className="flex flex-col text-left truncate mr-2">
                            <span className="truncate">{m.name}</span>
                            {m.badge && (
                              <span className="text-[10px] text-zinc-500 font-mono">
                                {m.badge}
                              </span>
                            )}
                          </div>
                          {m.id === selectedModelId && (
                            <Check className="h-3 w-3 text-blue-400 shrink-0" />
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Reasoning Effort Pill (if supported by chosen model) */}
              {selectedModelObj.supportsReasoning && (
                <div className="sm:relative" ref={effortDropdownRef}>
                  <button
                    type="button"
                    onClick={() => setIsEffortPickerOpen(!isEffortPickerOpen)}
                    className="flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/6 transition-colors cursor-pointer capitalize"
                    title="Reasoning effort"
                    aria-expanded={isEffortPickerOpen}
                  >
                    <span>{reasoningEffort} effort</span>
                    <ChevronDown className="h-3 w-3 text-zinc-500" />
                  </button>

                  {isEffortPickerOpen && (
                    <div className="absolute inset-x-2 bottom-full mb-2 sm:right-auto sm:left-0 sm:w-32 rounded-xl border border-[#242634] bg-[#0d0e14] p-1.5 shadow-2xl z-30">
                      {(["low", "medium", "high"] as ReasoningEffort[]).map((eff) => (
                        <button
                          key={eff}
                          type="button"
                          onClick={() => {
                            setReasoningEffort(eff);
                            setIsEffortPickerOpen(false);
                          }}
                          className={`flex w-full items-center justify-between px-2.5 py-1.5 rounded-lg text-xs capitalize transition-colors cursor-pointer ${
                            eff === reasoningEffort
                              ? "bg-[#181924] text-zinc-100 font-medium"
                              : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                          }`}
                        >
                          <span>{eff}</span>
                          {eff === reasoningEffort && (
                            <Check className="h-3 w-3 text-blue-400" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Real Branch Selector Dropdown */}
              <div className="min-w-0 sm:relative" ref={branchDropdownRef}>
                <button
                  type="button"
                  onClick={() => setIsBranchPickerOpen(!isBranchPickerOpen)}
                  className="flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1.5 text-xs font-mono text-zinc-300 hover:bg-white/6 transition-colors cursor-pointer"
                  title="Base branch"
                  aria-expanded={isBranchPickerOpen}
                >
                  <GitBranch className="h-3 w-3 text-blue-400" />
                  {isFetchingBranches ? (
                    <Loader2 className="h-3 w-3 animate-spin text-zinc-500" />
                  ) : (
                    <span className="max-w-32 truncate">{selectedBranch}</span>
                  )}
                  <ChevronDown className="h-3 w-3 text-zinc-500" />
                </button>

                {isBranchPickerOpen && (
                  <div className="absolute inset-x-2 bottom-full mb-2 sm:right-auto sm:left-0 sm:w-60 rounded-xl border border-[#242634] bg-[#0d0e14] p-2 shadow-2xl z-30">
                    <div className="px-2 py-1 text-xs font-medium text-zinc-400 flex items-center justify-between">
                      <span>Base Branch</span>
                      <span className="text-[9px] text-zinc-600 font-mono">
                        {branches.length} branches
                      </span>
                    </div>

                    <div className="relative my-1">
                      <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-zinc-500" />
                      <input
                        type="text"
                        value={branchSearch}
                        onChange={(e) => setBranchSearch(e.target.value)}
                        aria-label="Search branches"
                        placeholder="Search branches"
                        className="w-full rounded-md border border-[#242634] bg-[#101117] py-1 pl-6 pr-2 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-hidden"
                      />
                    </div>

                    <div className="max-h-48 overflow-y-auto space-y-1 py-1">
                      {filteredBranches.map((b) => (
                        <button
                          key={b.name}
                          type="button"
                          onClick={() => {
                            setSelectedBranch(b.name);
                            setIsBranchPickerOpen(false);
                          }}
                          className={`flex w-full items-center justify-between px-2 py-1.5 rounded-md text-xs font-mono transition-colors cursor-pointer ${
                            b.name === selectedBranch
                              ? "bg-[#181924] text-zinc-100 font-medium"
                              : "text-zinc-400 hover:bg-[#13141c] hover:text-zinc-200"
                          }`}
                        >
                          <span className="truncate">{b.name}</span>
                          {b.name === selectedBranch && (
                            <Check className="h-3 w-3 text-blue-400 shrink-0" />
                          )}
                        </button>
                      ))}
                    </div>

                    <div className="mt-1.5 border-t border-[#1c1d25] pt-1.5 px-2 text-[10px] text-zinc-500">
                      PR will be created against{" "}
                      <span className="text-blue-400 font-mono font-medium">
                        {selectedBranch}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Isolated VM Mode Pill */}
              <div
                title="Executed inside ephemeral Linux microVM with strict egress firewall rules"
                className="flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1.5 text-xs font-medium text-zinc-400"
              >
                <Lock className="h-3 w-3 text-blue-400" />
                <span>Isolated VM</span>
              </div>
            </div>

            <div className="ml-auto flex items-center gap-2">
              <button
                type="submit"
                disabled={!prompt.trim() || isSubmitting}
                className="cw-button cw-button-primary"
                aria-label="Start task"
              >
                {isSubmitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                )}
                <span>Start task</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
