"use client";

import { useEffect, useState, useCallback, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { SAMPLE_REPO, SampleHarnessSchema } from "@cloud-worker/shared";
import type { Task, UserPublicProfile, CreateTaskInput, SampleHarness } from "@cloud-worker/shared";
import {
  fetchTasks,
  fetchSampleHarnesses,
  getCurrentUser,
  createTask,
  fetchGitHubRepositories,
  logout,
} from "../lib/api";
import { ProjectHistoryPanel } from "../components/ProjectHistoryPanel";
import {
  T3TaskComposer,
  type InstalledRepoItem,
  type SelectedRepoRef,
} from "../components/T3TaskComposer";
import { TaskWorkspace } from "../components/TaskWorkspace";
import { SettingsModal, type SettingsTab } from "../components/SettingsModal";
import { LandingWalkthrough } from "../components/LandingWalkthrough";
import {
  Plus,
  GitBranch,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  Loader2,
} from "lucide-react";

const desktopQuery = "(min-width: 64rem)";

function subscribeToDesktop(onChange: () => void) {
  const media = window.matchMedia(desktopQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

export default function DashboardPage() {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<UserPublicProfile | null>(null);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const isDesktop = useSyncExternalStore(
    subscribeToDesktop,
    () => window.matchMedia(desktopQuery).matches,
    () => false,
  );
  const [desktopHistoryOpen, setDesktopHistoryOpen] = useState(true);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const isHistoryPanelOpen = isDesktop ? desktopHistoryOpen : mobileHistoryOpen;
  const toggleHistory = () => {
    if (isDesktop) setDesktopHistoryOpen((open) => !open);
    else setMobileHistoryOpen((open) => !open);
  };
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmittingTask, setIsSubmittingTask] = useState(false);

  // Repositories state: null by default per user specification
  const [availableRepos, setAvailableRepos] = useState<InstalledRepoItem[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<SelectedRepoRef | null>(null);
  const [sampleHarnesses, setSampleHarnesses] = useState<SampleHarness[]>(["antigravity"]);
  const [initialSampleHarness, setInitialSampleHarness] = useState<SampleHarness>();

  const loadTasks = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await fetchTasks();
      setTasks(data);
    } catch (err) {
      console.error("Failed to load tasks:", err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const loadRepositories = useCallback(async () => {
    try {
      const repos = await fetchGitHubRepositories();
      setAvailableRepos(repos);
    } catch (err) {
      console.warn("Could not fetch user repositories:", err);
    }
  }, []);

  // Initial session verification
  useEffect(() => {
    let ignore = false;
    async function initSession() {
      try {
        const user = await getCurrentUser();
        if (ignore) return;

        if (user) {
          setCurrentUser(user);

          if (user.onboardingCompleted !== true) {
            router.push("/onboarding");
            return;
          }

          const returnUrl = new URL(window.location.href);
          const sample = returnUrl.searchParams.get("sample");
          const requestedHarness = SampleHarnessSchema.safeParse(sample);
          if (sample === "1" || requestedHarness.success) {
            setSelectedRepo(SAMPLE_REPO);
            if (requestedHarness.success) setInitialSampleHarness(requestedHarness.data);
            returnUrl.searchParams.delete("sample");
            window.history.replaceState(null, "", returnUrl);
          }
          if (returnUrl.searchParams.get("settings") === "repositories") {
            setSettingsTab("repositories");
            returnUrl.searchParams.delete("settings");
            window.history.replaceState(null, "", returnUrl);
          }

          // Load tasks and connected repositories for user
          await Promise.all([
            loadTasks(),
            loadRepositories(),
            fetchSampleHarnesses().then((harnesses) => {
              if (!ignore && harnesses.length > 0) setSampleHarnesses(harnesses);
            }).catch(() => {}),
          ]);
        } else {
          setCurrentUser(null);
        }
      } catch (err) {
        if (!ignore) {
          console.error("Session check error:", err);
          setCurrentUser(null);
        }
      } finally {
        if (!ignore) {
          setIsAuthChecking(false);
        }
      }
    }

    initSession();
    return () => {
      ignore = true;
    };
  }, [router, loadTasks, loadRepositories]);

  const handleSignOut = async () => {
    try {
      await logout();
    } catch (err) {
      console.warn("Sign out request failed, clearing local session anyway:", err);
    }
    setCurrentUser(null);
    setTasks([]);
    setAvailableRepos([]);
    setSelectedRepo(null);
    setActiveTaskId(null);
    router.push("/login");
  };

  const handleCreateTask = async (input: CreateTaskInput) => {
    setIsSubmittingTask(true);
    try {
      const newTask = await createTask(input);
      setTasks((prev) => [newTask, ...prev]);
      setActiveTaskId(newTask.id);
    } catch (err) {
      console.error("Failed to create task:", err);
      alert(err instanceof Error ? err.message : "Failed to create task");
    } finally {
      setIsSubmittingTask(false);
    }
  };

  const handleNewTaskForProject = (repo: SelectedRepoRef) => {
    setSelectedRepo(repo);
    setActiveTaskId(null);
    setMobileHistoryOpen(false);
  };

  const handleNewTaskGlobal = () => {
    setActiveTaskId(null);
    setMobileHistoryOpen(false);
  };

  const handlePullRequestAvailable = useCallback((taskId: string, pullRequestUrl: string) => {
    setTasks((currentTasks) => currentTasks.map((task) =>
      task.id === taskId ? { ...task, pullRequestUrl } : task,
    ));
  }, []);

  const handleCloseSettings = useCallback(() => {
    setSettingsTab(null);
    getCurrentUser()
      .then((user) => {
        if (user) setCurrentUser(user);
      })
      .catch(() => {});
  }, []);

  const activeTask = tasks.find((t) => t.id === activeTaskId) || null;

  if (isAuthChecking) {
    return (
      <div suppressHydrationWarning className="flex h-screen w-screen items-center justify-center bg-background text-zinc-100">
        <div suppressHydrationWarning className="flex items-center gap-3 text-xs text-zinc-400 font-mono">
          <Loader2 aria-hidden="true" className="size-4 animate-spin text-accent" />
          <span>Loading workspace…</span>
        </div>
      </div>
    );
  }

  // If user is not authenticated, render the minimalist single-view landing page
  if (!currentUser) {
    return <LandingWalkthrough />;
  }

  // Active project badge initials
  const projectName = activeTask
    ? activeTask.repo.repo
    : selectedRepo
      ? selectedRepo.repo
      : "";
  const currentBranch = activeTask
    ? activeTask.repo.branch
    : selectedRepo
      ? selectedRepo.branch
      : "";

  return (
    <div
      suppressHydrationWarning
      className="cw-workspace flex h-dvh w-full overflow-hidden bg-background text-foreground"
    >
      {/* Left Side History Panel (Project Stacks like T3 Code) */}
      <ProjectHistoryPanel
        tasks={tasks}
        activeTaskId={activeTaskId}
        onSelectTask={(id) => {
          setActiveTaskId(id);
          setMobileHistoryOpen(false);
        }}
        onNewTaskForProject={handleNewTaskForProject}
        onNewTaskGlobal={handleNewTaskGlobal}
        onOpenAuth={() => {
          setSettingsTab("account");
          setMobileHistoryOpen(false);
        }}
        onRefresh={loadTasks}
        isLoading={isLoading}
        currentUser={currentUser}
        isOpen={isHistoryPanelOpen}
        onToggleOpen={toggleHistory}
      />

      {/* Main Workspace Area (Right of history panel) */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden">
        <header className="z-20 flex h-14 shrink-0 items-center justify-between gap-2 border-b border-line bg-panel px-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={toggleHistory}
              aria-label={isHistoryPanelOpen ? "Close project threads" : "Open project threads"}
              aria-expanded={isHistoryPanelOpen}
              aria-controls="project-threads"
              className="cw-icon-button"
            >
              {isHistoryPanelOpen ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
            </button>
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden max-w-[12rem] truncate text-zinc-400 sm:inline">
                {projectName || "Workspace"}
              </span>
              <span className="hidden text-zinc-600 sm:inline" aria-hidden="true">/</span>
              <span className="truncate font-medium text-zinc-100">
                {activeTask ? activeTask.prompt.split("\n")[0] || "Task" : (
                  <>
                    <span className="sm:hidden">{projectName || "Workspace"}</span>
                    <span className="hidden sm:inline">New thread</span>
                  </>
                )}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
            {currentBranch && (
              <span className="hidden max-w-40 items-center gap-1.5 text-xs text-zinc-400 md:inline-flex" title={currentBranch}>
                <GitBranch size={14} className="shrink-0" />
                <span className="truncate font-mono">{currentBranch}</span>
              </span>
            )}
            {activeTask && (
              <button type="button" onClick={handleNewTaskGlobal} aria-label="New thread" className="cw-icon-button">
                <Plus size={17} />
              </button>
            )}
            <button type="button" onClick={() => setSettingsTab("account")} aria-label="Settings" className="cw-icon-button">
              <Settings size={17} />
            </button>
          </div>
        </header>

        {/* Main Canvas Area */}
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {activeTask ? (
            <TaskWorkspace
              key={activeTask.id}
              task={activeTask}
              onRefresh={loadTasks}
              onPullRequestAvailable={handlePullRequestAvailable}
            />
          ) : (
            <T3TaskComposer
              selectedRepo={selectedRepo}
              availableRepos={availableRepos}
              sampleHarnesses={sampleHarnesses}
              initialSampleHarness={initialSampleHarness}
              onSelectRepo={(r) => setSelectedRepo(r)}
              onClearRepo={() => setSelectedRepo(null)}
              onSubmit={handleCreateTask}
              isSubmitting={isSubmittingTask}
              defaultModel={currentUser?.defaultModel || "codex"}
              defaultAuthMode={currentUser?.defaultAuthMode || "subscription"}
              onOpenRepositorySettings={() => setSettingsTab("repositories")}
            />
          )}
        </main>
      </div>

      {settingsTab && (
        <SettingsModal
          initialTab={settingsTab}
          onRepositoriesChange={setAvailableRepos}
          onClose={handleCloseSettings}
          currentUser={currentUser}
          onSignOut={handleSignOut}
        />
      )}
    </div>
  );
}
