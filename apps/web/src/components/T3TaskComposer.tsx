"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import {
  TaskProviderSchema,
  resolveTaskProvider,
  type TaskProvider,
  getAvailableModels,
  resolveClaudeModel,
  type CreateTaskInput,
  type ReasoningEffort,
  type ModelOption,
  type McpServer,
} from "@cloud-worker/shared";
import {
  fetchGitHubBranches,
  fetchAvailableModels,
  mcpLibrary,
  McpSelectionChangedError,
  type GitHubBranch,
} from "../lib/api";
import {
  ArrowUp,
  GitBranch,
  FolderGit2,
  Check,
  Search,
  Loader2,
  ArrowRight,
} from "lucide-react";
import { taskProviders } from "../lib/providers";
import { ProviderIcon } from "./ProviderIcon";
import { WorkspaceSelect } from "./WorkspaceSelect";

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
  settingsOpen: boolean;
  onOpenProviderSettings: () => void;
  onOpenRepositorySettings?: () => void;
}

const reasoningOptions = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
] satisfies { value: ReasoningEffort; label: string }[];

export function T3TaskComposer({
  selectedRepo,
  availableRepos,
  onSelectRepo,
  onClearRepo,
  onSubmit,
  isSubmitting,
  defaultModel = "codex",
  defaultAuthMode = "subscription",
  settingsOpen,
  onOpenProviderSettings,
  onOpenRepositorySettings,
}: T3TaskComposerProps) {
  const [prompt, setPrompt] = useState("");
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [mcpUnavailable, setMcpUnavailable] = useState(false);
  const [mcpConflicts, setMcpConflicts] = useState(0);

  useEffect(() => {
    if (settingsOpen) return;
    let active = true;
    mcpLibrary().then((library) => {
      if (!active) return;
      setServers(library.servers.filter((server) => server.enabled));
      setMcpUnavailable(false);
    }).catch(() => {
      if (!active) return;
      setServers([]);
      setMcpUnavailable(true);
    });
    return () => { active = false; };
  }, [settingsOpen, mcpConflicts]);

  const [harness, setHarness] = useState(() => resolveTaskProvider(defaultModel));
  const [selectedModelId, setSelectedModelId] = useState(() => resolveClaudeModel(defaultModel));
  const [chosenEffort, setChosenEffort] = useState<ReasoningEffort>();
  const [catalog, setCatalog] = useState<{ provider: TaskProvider; models: ModelOption[]; error?: string } | null>(null);
  const [previousDefault, setPreviousDefault] = useState(defaultModel);
  if (previousDefault !== defaultModel) {
    setPreviousDefault(defaultModel);
    setChosenEffort(undefined);
    setHarness(resolveTaskProvider(defaultModel));
    setSelectedModelId(resolveClaudeModel(defaultModel));
    setCatalog(null);
  }

  // Settings can replace a Codex session without changing the default provider.
  if (settingsOpen && catalog?.provider === "codex") setCatalog(null);

  // Real Branches state
  const [branches, setBranches] = useState<GitHubBranch[]>([]);
  const [selectedBranch, setSelectedBranch] = useState<string>("main");
  const [isFetchingBranches, setIsFetchingBranches] = useState(false);
  // Repo search for the prominent selection view
  const [repoSearch, setRepoSearch] = useState("");

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (settingsOpen) return;
    let ignore = false;
    async function loadModels() {
      try {
        const models = await fetchAvailableModels(harness);
        if (ignore) return;
        setCatalog({ provider: harness, models });
        const first = models[0];
        if ((harness === "opencode" || harness === "grok-build") && first) {
          setSelectedModelId((id) => !id || id === harness ? first.id : id);
        }
      } catch (error) {
        if (ignore) return;
        if (harness === "codex") {
          const models = getAvailableModels(harness, defaultAuthMode === "api_key");
          setCatalog({
            provider: harness,
            models: models.map(model => model.id === "codex" || model.requiresApiKey ? model : { ...model, badge: "Fallback" }),
          });
        } else {
          setCatalog({ provider: harness, models: [], error: error instanceof Error ? error.message : "Could not load models." });
        }
      }
    }
    void loadModels();
    return () => { ignore = true; };
  }, [harness, defaultModel, defaultAuthMode, settingsOpen]);

  // Fetch real branches from GitHub whenever selectedRepo changes
  useEffect(() => {
    if (!selectedRepo) return;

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

  const currentCatalog = catalog?.provider === harness ? catalog : null;
  const supportsMcp = harness !== "antigravity" && harness !== "grok-build";
  const harnessModels = currentCatalog?.models ?? [];
  // A subscription can expire while the composer is open. Don't select
  // a billable API model on the user's behalf.
  const selectedModelObj = harnessModels.find((model) => model.id === selectedModelId)
    ?? (harness === "opencode" || harness === "grok-build" || selectedModelId.startsWith("claude-code/") ? undefined : harnessModels[0]);

  const efforts = selectedModelObj?.supportedEfforts;
  const effortChoices = efforts?.map(value => ({
    value, label: value === "xhigh" ? "Extra high" : value.charAt(0).toUpperCase() + value.slice(1),
  })) ?? reasoningOptions;
  const reasoningEffort = effortChoices.find(choice => choice.value === chosenEffort)?.value
    ?? selectedModelObj?.defaultEffort ?? "medium";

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

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const taskServers = supportsMcp ? servers : [];
    if (!selectedRepo || !selectedModelObj || !taskServers) return;
    if (!prompt.trim() || isSubmitting || isFetchingBranches) return;

    await onSubmit({
      repo: {
        owner: selectedRepo.owner,
        repo: selectedRepo.repo,
        branch: selectedBranch || selectedRepo.branch || "main",
        installationId: selectedRepo.installationId,
      },
      prompt: prompt.trim(),
      mcpServers: taskServers.filter(({ id }) => !excluded.includes(id)).map(({ id, version }) => ({ id, version })),
      model: selectedModelObj.id,
      // Only live catalogs can advertise an explicit "none" override.
      reasoningEffort: selectedModelObj.supportsReasoning && (efforts || reasoningEffort !== "none")
        ? reasoningEffort : undefined,
    }).catch((err: unknown) => {
      if (err instanceof McpSelectionChangedError) {
        setServers(null);
        setMcpConflicts((count) => count + 1);
      } else {
        alert(err instanceof Error ? err.message : "Failed to create task");
      }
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
        <div className="mt-3 mb-4 flex max-w-full flex-wrap items-center gap-2">
          <WorkspaceSelect
            label="Switch repository"
            search="Search repositories"
            value={`${selectedRepo.owner}/${selectedRepo.repo}`}
            placeholder={`${selectedRepo.owner}/${selectedRepo.repo}`}
            choices={availableRepos.map((repo) => ({
              value: repo.fullName, label: repo.fullName, icon: <FolderGit2 size={15} aria-hidden="true" className="shrink-0 text-accent" />,
            }))}
            onChange={(name) => {
              const repo = availableRepos.find((item) => item.fullName === name);
              if (!repo) return;
              const branch = repo.defaultBranch || "main";
              onSelectRepo({ owner: repo.owner, repo: repo.name, branch, installationId: repo.installationId });
              setSelectedBranch(branch);
              setBranches([]);
            }}
            footer={onClearRepo && (
              <button type="button" onClick={onClearRepo}
                className="flex w-full cursor-pointer items-center justify-between border-t border-line px-3 py-2.5 text-accent hover:bg-elevated">
                Browse repositories <ArrowRight size={14} aria-hidden="true" />
              </button>
            )}
          />
          <WorkspaceSelect
            label="Base branch"
            search="Search branches"
            className="max-w-52 font-mono"
            value={selectedBranch}
            disabled={isFetchingBranches || !branches.length}
            placeholder={isFetchingBranches ? "Loading…" : selectedBranch}
            choices={branches.map(({ name }) => ({
              value: name, label: name, icon: <GitBranch size={14} aria-hidden="true" className="shrink-0 text-zinc-400" />,
            }))}
            onChange={setSelectedBranch}
          />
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

          {supportsMcp && mcpConflicts > 0 && !mcpUnavailable && (
            <p role="status" className="mb-2 text-xs text-amber-300">
              {servers ? "Your MCP servers changed. Review the selection before submitting again." : "Refreshing MCP servers…"}
            </p>
          )}
          {supportsMcp && servers && servers.length > 0 && (
            <div role="group" aria-label="MCP servers for this task" className="mb-3 flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
              <span className="mr-1">MCP</span>
              {servers.map(({ id, name, allowedTools }) => (
                <button type="button" key={id} aria-pressed={!excluded.includes(id)} title={allowedTools.join(", ")}
                  onClick={() => setExcluded((ids) => ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id])}
                  className="flex cursor-pointer items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 hover:text-foreground aria-pressed:text-accent">
                  {!excluded.includes(id) && <Check size={12} aria-hidden="true" />}{name}
                </button>
              ))}
            </div>
          )}
          {supportsMcp && mcpUnavailable && <p role="status" className="mb-2 text-xs text-amber-300">Could not load MCP servers. This task will run without them.</p>}
          <div className="cw-composer-actions">
            <WorkspaceSelect
              label="Provider"
              className="cw-provider-picker"
              choices={TaskProviderSchema.options.map((provider) => ({
                value: provider, label: taskProviders[provider].name, icon: <ProviderIcon provider={provider} />,
              }))}
              value={harness}
              onChange={(provider) => {
                if (provider === harness) return;
                setHarness(provider);
                setCatalog(null);
                setSelectedModelId(provider === resolveTaskProvider(defaultModel) ? resolveClaudeModel(defaultModel) : "");
                setChosenEffort(undefined);
              }}
            />
            <WorkspaceSelect
              label="Model"
              className="cw-model-picker"
              value={selectedModelObj?.id ?? null}
              disabled={!harnessModels.length}
              placeholder={!currentCatalog ? "Loading models…" : harnessModels.length ? "Choose a model" : "No models"}
              choices={harnessModels.map(({ id, name, badge }) => ({ value: id, label: name, badge }))}
              search={harnessModels.length > 8 ? "Search models" : undefined}
              onChange={(id) => {
                const model = harnessModels.find((option) => option.id === id);
                if (!model) return;
                setSelectedModelId(model.id);
                setChosenEffort(undefined);
              }}
            />
            {selectedModelObj?.supportsReasoning && (
              <WorkspaceSelect
                label="Reasoning effort"
                className="cw-effort-picker"
                value={reasoningEffort}
                choices={effortChoices}
                onChange={setChosenEffort}
              />
            )}
            <button
              type="submit"
              disabled={(supportsMcp && !servers) || !selectedModelObj || !prompt.trim() || isSubmitting || isFetchingBranches}
              className="cw-button cw-button-primary size-11 p-0 sm:size-9"
              aria-label="Start task"
              title="Start task"
            >
              {isSubmitting ? <Loader2 size={16} className="motion-safe:animate-spin" /> : <ArrowUp size={17} />}
            </button>
          </div>
          {harness === "antigravity" && <p className="mt-2 text-xs text-zinc-400">{taskProviders.antigravity.tagline}</p>}
          {currentCatalog && !harnessModels.length && (
            <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              {currentCatalog.error ?? `Connect ${taskProviders[harness].name} to load your models.`}
              <button type="button" onClick={onOpenProviderSettings} className="text-blue-400 hover:text-blue-300">
                Provider settings
              </button>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
