"use client";

import { useCallback, useEffect, useState } from "react";
import type { GitHubInstallation, GitHubRepository } from "@cloud-worker/shared";
import { ExternalLink, RefreshCw } from "lucide-react";
import { fetchGitHubInstallations, fetchGitHubRepositories, fetchGitHubStatus } from "../lib/api";
import { GitHubLogo } from "./Brand";

type RepositorySettings =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "error" }
  | {
      kind: "ready";
      installUrl: string;
      installations: GitHubInstallation[];
      repositories: GitHubRepository[];
    };

export function RepositorySettings({
  userId,
  onRepositoriesChange,
}: {
  userId: string;
  onRepositoriesChange: (repositories: GitHubRepository[]) => void;
}) {
  const [connection, setConnection] = useState<RepositorySettings>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);

  const refreshRepositories = useCallback(() => {
    setConnection({ kind: "loading" });
    setRefresh((value) => value + 1);
  }, []);

  useEffect(() => {
    window.addEventListener("focus", refreshRepositories);
    return () => window.removeEventListener("focus", refreshRepositories);
  }, [refreshRepositories]);

  useEffect(() => {
    let ignore = false;
    async function loadConnection() {
      try {
        const status = await fetchGitHubStatus();
        if (ignore) return;
        if (!status.configured || !status.installUrl) {
          setConnection({ kind: "unavailable" });
          return;
        }

        const [installations, repositories] = await Promise.all([
          fetchGitHubInstallations(),
          fetchGitHubRepositories(),
        ]);
        if (ignore) return;
        setConnection({ kind: "ready", installUrl: status.installUrl, installations, repositories });
        onRepositoriesChange(repositories);
      } catch {
        if (!ignore) setConnection({ kind: "error" });
      }
    }

    void loadConnection();
    return () => { ignore = true; };
  }, [refresh, onRepositoriesChange]);

  return (
    <section className="space-y-4 p-5 sm:p-6" aria-labelledby="repository-settings-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="repository-settings-title" className="text-sm font-semibold text-zinc-100">Repositories</h3>
          <p className="mt-1 text-xs leading-relaxed text-zinc-400">
            Grant the Cloud Worker GitHub App access to the repositories you want to use.
          </p>
        </div>
        <button
          type="button"
          onClick={refreshRepositories}
          disabled={connection.kind === "loading"}
          className="cw-button cw-button-secondary"
        >
          <RefreshCw size={14} className={connection.kind === "loading" ? "animate-spin" : undefined} />
          Refresh
        </button>
      </div>

      {connection.kind === "loading" && (
        <p role="status" className="text-sm text-zinc-400">Checking GitHub access…</p>
      )}
      {connection.kind === "error" && (
        <p role="alert" className="rounded-lg border border-rose-900/60 bg-rose-950/30 p-3 text-sm text-rose-200">
          GitHub access couldn’t be checked. Try refreshing.
        </p>
      )}
      {connection.kind === "unavailable" && (
        <p role="status" className="rounded-lg border border-line bg-panel p-3 text-sm leading-relaxed text-zinc-300">
          The GitHub App isn’t configured on this server. Ask your Cloud Worker administrator to enable repository access.
        </p>
      )}
      {connection.kind === "ready" && (
        <>
          {connection.installations.length === 0 && (
            <a
              href={`${connection.installUrl}?${new URLSearchParams({ state: userId })}`}
              target="_blank"
              rel="noreferrer"
              className="cw-button cw-button-primary"
            >
              <GitHubLogo />
              Connect GitHub repositories
              <ExternalLink size={14} />
            </a>
          )}

          {connection.installations.length > 0 && (
            <ul aria-label="GitHub installations" className="divide-y divide-line rounded-lg border border-line bg-panel">
              {connection.installations.map((installation) => (
                <li key={installation.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <span className="break-all text-sm text-zinc-200">{installation.accountLogin}</span>
                  <a
                    href={`https://github.com/settings/installations/${installation.id}`}
                    target="_blank"
                    rel="noreferrer"
                    className="cw-button cw-button-secondary"
                  >
                    Manage access
                    <ExternalLink size={14} />
                  </a>
                </li>
              ))}
            </ul>
          )}

          {connection.repositories.length > 0 ? (
            <div className="space-y-2">
              <h4 className="text-xs font-medium text-zinc-300">Available repositories ({connection.repositories.length})</h4>
              <ul className="max-h-56 overflow-y-auto divide-y divide-line rounded-lg border border-line">
                {connection.repositories.map((repository) => (
                  <li key={repository.id} className="px-3 py-2 text-sm break-all text-zinc-300">{repository.fullName}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm leading-relaxed text-zinc-400">
              {connection.installations.length
                ? "No repositories are available yet. Manage access on GitHub, then refresh."
                : "Choose the repositories to share on GitHub, then return here to pick one."}
            </p>
          )}
        </>
      )}
    </section>
  );
}
