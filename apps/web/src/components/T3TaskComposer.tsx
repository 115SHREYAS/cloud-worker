"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import {
  AVAILABLE_MODELS,
  SAMPLE_REPO,
  DEFAULT_CLAUDE_MODEL,
  getAvailableModels,
  isSampleRepo,
  SampleHarnessSchema,
  resolveClaudeModel,
  type CreateTaskInput,
  type ReasoningEffort,
  type ModelOption,
  type SampleHarness,
} from "@cloud-worker/shared";
import {
  fetchGitHubBranches,
  fetchAvailableModels,
  fetchAuthStatus,
  type GitHubBranch,
} from "../lib/api";
import {
  ArrowUp,
  ChevronDown,
  GitBranch,
  FolderGit2,
  Check,
  Search,
  Loader2,
  ArrowRight,
  Sparkles,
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
  sampleHarnesses: SampleHarness[];
  initialSampleHarness?: SampleHarness;
  onSelectRepo: (repo: SelectedRepoRef) => void;
  onClearRepo?: () => void;
  onSubmit: (input: CreateTaskInput) => Promise<void>;
  isSubmitting: boolean;
  defaultModel?: string;
  defaultAuthMode?: string;
  onOpenRepositorySettings?: () => void;
}

const SAMPLE_PROMPT = "Add support for a custom greeting and cover it with a test.";
const SAMPLE_HARNESS_LABELS = { opencode: "OpenCode", antigravity: "Google Antigravity" } satisfies Record<SampleHarness, string>;

const reasoningOptions = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
] satisfies { value: ReasoningEffort; label: string }[];

export function T3TaskComposer({
  selectedRepo,
  availableRepos,
  sampleHarnesses,
  initialSampleHarness,
  onSelectRepo,
  onClearRepo,
  onSubmit,
  isSubmitting,
  defaultModel = "codex",
  defaultAuthMode = "subscription",
  onOpenRepositorySettings,
}: T3TaskComposerProps) {
  const isSample = !!selectedRepo && isSampleRepo(selectedRepo);
  const [prompt, setPrompt] = useState(() => isSample ? SAMPLE_PROMPT : "");
  const [sampleSelection, setSampleSelection] = useState(initialSampleHarness);
  const sampleHarness = sampleSelection && sampleHarnesses.includes(sampleSelection)
    ? sampleSelection
    : sampleHarnesses[0] ?? "antigravity";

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
  const [isBranchPickerOpen, setIsBranchPickerOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const repoDropdownRef = useRef<HTMLDivElement>(null);
  const branchDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let ignore = false;
    async function loadModels() {
      const authStatus = await fetchAuthStatus(harness).catch(() => null);
      const mode = harness === "claude"
        ? "api_key"
        : authStatus?.authMode || (defaultAuthMode === "api_key" ? "api_key" : "subscription");
      if (ignore) return;
      if (harness === "codex") setHarnessAuthMode(mode);

      const fetched = await fetchAvailableModels(harness, mode).catch(() => []);
      if (ignore) return;
      const options = fetched.length > 0 ? fetched : getAvailableModels(harness, mode === "api_key");
      setHarnessModels(options);
      setSelectedModelId((current) => options.some((model) => model.id === current) ? current : options[0]?.id ?? current);
    }

    void loadModels();
    return () => { ignore = true; };
  }, [harness, defaultAuthMode]);

  // Fetch real branches from GitHub whenever selectedRepo changes
  useEffect(() => {
    if (!selectedRepo || isSampleRepo(selectedRepo)) return;

    const repo = selectedRepo;
    let ignore = false;

    async function loadBranches() {
      setIsFetchingBranches(true);
      try {
        const realBranches = await fetchGitHubBranches(
          repo.owner,
          repo.repo,
          repo.installationId,
        );

        if (!ignore) {
          setBranches(realBranches);
          // If the current branch is not in the fetched branches, pick default
          const hasBranch = realBranches.some(
            (b) => b.name === repo.branch,
          );
          if (hasBranch) {
            setSelectedBranch(repo.branch);
          } else if (realBranches.length > 0) {
            setSelectedBranch(realBranches[0].name);
          } else {
            setSelectedBranch(repo.branch || "main");
          }
        }
      } catch (err) {
        if (!ignore) {
          console.warn("Failed to load branches:", err);
          setSelectedBranch(repo.branch || "main");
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
      if (!(e.target instanceof Node)) return;
      if (
        repoDropdownRef.current &&
        !repoDropdownRef.current.contains(e.target)
      ) {
        setIsRepoPickerOpen(false);
      }
      if (
        branchDropdownRef.current &&
        !branchDropdownRef.current.contains(e.target as Node)
      ) {
        setIsBranchPickerOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsRepoPickerOpen(false);
        setIsBranchPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);

  const selectedModelObj = useMemo(() => {
    return (
      harnessModels.find((m) => m.id === selectedModelId) ||
      harnessModels[0] ||
      AVAILABLE_MODELS.find((m) => m.id === selectedModelId) ||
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
    if (!prompt.trim() || isSubmitting || (!isSample && isFetchingBranches)) return;

    await onSubmit({
      repo: {
        owner: selectedRepo.owner,
        repo: selectedRepo.repo,
        branch: isSample ? SAMPLE_REPO.branch : selectedBranch || selectedRepo.branch || "main",
        installationId: selectedRepo.installationId,
      },
      prompt: prompt.trim(),
      harness: isSample ? sampleHarness : harness,
      model: isSample ? sampleHarness : selectedModelObj.id,
      reasoningEffort: !isSample && selectedModelObj.supportsReasoning ? reasoningEffort : undefined,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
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
          <button
            type="button"
            onClick={() => {
              onSelectRepo(SAMPLE_REPO);
              setSelectedBranch(SAMPLE_REPO.branch);
              setPrompt(SAMPLE_PROMPT);
            }}
            className="mt-5 inline-flex items-center gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs font-medium text-blue-200 hover:bg-blue-500/20"
          >
            <Sparkles className="h-3.5 w-3.5" />
            Try a sample task
          </button>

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
    <div className="flex flex-1 flex-col items-center justify-center-safe px-4 py-8 sm:py-16 selection:bg-blue-500/20 selection:text-blue-300">
      <div className="w-full max-w-[var(--workspace-content-width)]">
        <h1 className="text-3xl font-semibold tracking-[-0.04em] text-zinc-100 sm:text-4xl">New thread</h1>
        <div className="relative mt-3 mb-4 flex max-w-full flex-wrap items-center gap-2">
          <div className="flex min-w-0 max-w-full items-center" ref={repoDropdownRef}>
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
            {/* Repo Selection Dropdown */}
            {isRepoPickerOpen && (
              <div className="cw-workspace-popover absolute left-0 top-full z-30 mt-2 w-72 max-w-[calc(100vw-3rem)] rounded-lg border border-line bg-panel p-2 text-left">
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
                {onClearRepo && (
                  <button type="button" onClick={() => { setIsRepoPickerOpen(false); onClearRepo(); }} className="cw-composer-trigger mt-1 w-full px-2 py-2 text-left text-xs text-zinc-400">Browse repositories</button>
                )}
              </div>
            )}
          </div>
          {/* Real Branch Selector Dropdown */}
          <div className="min-w-0 max-w-full" ref={branchDropdownRef}>
            <button
              type="button"
              onClick={() => setIsBranchPickerOpen(!isBranchPickerOpen)}
              className="cw-composer-trigger flex min-h-9 max-w-full items-center gap-1.5 px-2 text-xs font-mono text-zinc-300"
              title="Base branch"
              aria-expanded={isBranchPickerOpen}
            >
              <GitBranch className="size-3.5 shrink-0 text-zinc-400" />
              {isFetchingBranches ? (
                <Loader2 className="h-3 w-3 animate-spin text-zinc-500" />
              ) : (
                <span className="max-w-32 truncate">{selectedBranch}</span>
              )}
              <ChevronDown className="h-3 w-3 text-zinc-500" />
            </button>

            {isBranchPickerOpen && (
              <div className="cw-workspace-popover absolute top-full left-0 z-30 mt-2 w-60 max-w-[calc(100vw-3rem)] rounded-lg border border-line bg-panel p-2">
                <div className="px-2 py-1 text-xs font-medium text-zinc-400 flex items-center justify-between">
                  <span>Base branch</span>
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
                  {filteredBranches.length === 0 && <p className="px-2 py-2 text-xs text-zinc-400">No matching branches.</p>}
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
                  Pull request base{" "}
                  <span className="text-blue-400 font-mono font-medium">
                    {selectedBranch}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Task composer */}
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
            className="block w-full resize-none bg-transparent text-sm leading-relaxed text-zinc-100 placeholder-zinc-500 focus:outline-hidden sm:text-base"
          />

          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_5.5rem_auto] items-center gap-1 border-t border-line pt-2.5 sm:gap-2">
            {isSample ? (
                <div className="col-span-3 flex flex-wrap items-center gap-2 text-xs text-zinc-300">
                  <select
                    aria-label="Sample harness"
                    aria-describedby="sample-harness-details"
                    value={sampleHarness}
                    disabled={isSubmitting}
                    onChange={(event) => setSampleSelection(SampleHarnessSchema.parse(event.target.value))}
                    className="rounded-lg border border-[#242634] bg-[#12131b] px-2.5 py-1 font-medium text-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-400"
                  >
                    {sampleHarnesses.map((choice) => (
                      <option key={choice} value={choice}>{SAMPLE_HARNESS_LABELS[choice]}</option>
                    ))}
                  </select>
                  <span id="sample-harness-details">
                    {sampleHarness === "opencode" ? (
                      <>
                        Free model · No provider sign-in. Keep prompts free of sensitive data.{" "}
                        <a href="https://opencode.ai/docs/console/models/#free-models" target="_blank" rel="noreferrer" className="text-blue-300 underline">Model data terms</a>
                      </>
                    ) : "Google sign-in required for this task"}
                  </span>
                </div>
            ) : <>
            <label className="cw-composer-trigger relative grid size-9 place-items-center" title={harness === "codex" ? "OpenAI Codex" : "Claude Agent"}>
              <ProviderIcon provider={harness} />
              <ChevronDown size={9} className="pointer-events-none absolute right-0.5 bottom-1 text-zinc-500" />
              <select
                aria-label="Agent"
                value={harness}
                onChange={(event) => {
                  const provider = event.target.value;
                  if (provider === "codex" || provider === "claude") handleSelectHarness(provider);
                }}
                className="absolute inset-0 size-full cursor-pointer opacity-0"
              >
                <option value="codex">OpenAI Codex</option>
                <option value="claude">Claude Agent</option>
              </select>
            </label>

            <label className="relative min-w-0">
              <select
                aria-label="Model"
                title={selectedModelObj.name}
                value={selectedModelObj.id}
                onChange={(event) => {
                  const model = harnessModels.find((option) => option.id === event.target.value);
                  if (!model) return;
                  setSelectedModelId(model.id);
                  if (model.defaultEffort) setReasoningEffort(model.defaultEffort);
                }}
                className="cw-composer-select"
              >
                {harnessModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name}{model.badge ? ` (${model.badge})` : ""}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-zinc-500" />
            </label>

            <label className="relative min-w-0">
              <select
                aria-label="Reasoning effort"
                disabled={!selectedModelObj.supportsReasoning}
                value={selectedModelObj.supportsReasoning ? reasoningEffort : ""}
                onChange={(event) => {
                  const effort = reasoningOptions.find((option) => option.value === event.target.value);
                  if (effort) setReasoningEffort(effort.value);
                }}
                className="cw-composer-select"
              >
                <option value="" disabled>Effort</option>
                {reasoningOptions.map(({ value, label }) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
              <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-zinc-500" />
            </label>

            </>}
            <button
              type="submit"
              disabled={!prompt.trim() || isSubmitting || (!isSample && isFetchingBranches)}
              className="cw-button cw-button-primary ml-1 size-9 p-0"
              aria-label="Start task"
              title="Start task"
            >
              {isSubmitting ? <Loader2 size={16} className="motion-safe:animate-spin" /> : <ArrowUp size={17} />}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
