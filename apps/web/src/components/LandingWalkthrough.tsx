"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowRight, Check, FileDiff, FolderGit2, GitBranch, GitPullRequest,
  MessageSquare, Server, Terminal,
} from "lucide-react";
import { Brand, GitHubLogo, SiteHeader } from "./Brand";
import { ProviderIcon } from "./ProviderIcon";

const previewViews = [
  { id: "activity", label: "Activity", icon: MessageSquare },
  { id: "terminal", label: "Terminal", icon: Terminal },
  { id: "changes", label: "Changes", icon: FileDiff },
] satisfies { id: string; label: string; icon: typeof Terminal }[];

function WorkspacePreview() {
  const [view, setView] = useState("activity");

  return (
    <figure className="landing-preview" aria-label="Example Cloud Worker session">
      <div className="landing-preview-title">
        <span className="inline-flex min-w-0 items-center gap-2">
          <FolderGit2 size={15} className="shrink-0 text-accent" />
          <span className="truncate">storefront</span>
          <span className="text-zinc-600">/</span>
          <span className="truncate font-medium text-zinc-100">Fix checkout retry</span>
        </span>
        <span className="hidden items-center gap-1.5 font-mono text-xs text-zinc-400 sm:inline-flex">
          <GitBranch size={13} /> main
        </span>
      </div>

      <div className="landing-preview-layout">
        <aside className="landing-preview-rail">
          <div className="mb-4 flex items-center gap-2 text-zinc-300"><FolderGit2 size={14} /> storefront</div>
          <div className="rounded-md bg-elevated px-2.5 py-2 text-zinc-100">Fix checkout retry</div>
          <div className="px-2.5 py-2 text-zinc-500">Update product filters</div>
        </aside>

        <div className="min-w-0">
          <div className="landing-preview-tabs" aria-label="Preview views">
            {previewViews.map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>
                <Icon size={14} />
                {label}
              </button>
            ))}
          </div>
          <div className="landing-preview-content" aria-live="polite">
            {view === "activity" && (
              <>
                <p className="ml-auto max-w-fit rounded-xl bg-elevated px-4 py-3 text-sm leading-relaxed text-zinc-100">
                  Fix the retry path when checkout times out.
                </p>
                <div className="mt-5 flex items-start gap-2.5">
                  <ProviderIcon provider="codex" size={22} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium">OpenAI Codex</p>
                    <p className="mt-1 text-sm leading-relaxed text-zinc-400">
                      The retry now keeps the original request ID. I added a regression test for the timeout path.
                    </p>
                  </div>
                </div>
                <div className="landing-preview-result">
                  <span><Check size={15} /> Tests passed</span>
                  <span><GitPullRequest size={15} /> Ready for review</span>
                </div>
              </>
            )}
            {view === "terminal" && (
              <div className="rounded-lg border border-line bg-background p-4 font-mono text-xs leading-7 text-zinc-300">
                <p className="text-accent">$ pnpm test checkout</p>
                <p><span className="text-emerald-300">✓</span> retries after a timeout</p>
                <p><span className="text-emerald-300">✓</span> reuses the original request ID</p>
                <p className="mt-3 text-zinc-400">2 tests passed</p>
              </div>
            )}
            {view === "changes" && (
              <div className="overflow-auto rounded-lg border border-line bg-background font-mono text-xs leading-7">
                <p className="border-b border-line px-4 py-1.5 text-zinc-400">src/checkout/retry.ts</p>
                <pre className="bg-rose-950/35 px-4 text-rose-300">- return submit(order);</pre>
                <pre className="bg-emerald-950/35 px-4 text-emerald-300">+ return submit(order, &#123; requestId &#125;);</pre>
              </div>
            )}
          </div>
          <div className="landing-preview-status">
            <span><Server size={13} /> Linux sandbox</span>
            <span>Example session</span>
          </div>
        </div>
      </div>
    </figure>
  );
}

const workflow = [
  { icon: FolderGit2, title: "Pick a repository", description: "Connect GitHub and choose the branch your agent should start from." },
  { icon: Terminal, title: "Start a task", description: "Send a prompt to Codex or Claude Agent. Follow its terminal output and queue instructions as it works." },
  { icon: GitPullRequest, title: "Review the diff", description: "Review the branch, request edits, and open a GitHub pull request when you’re ready." },
];

export function LandingWalkthrough() {
  return (
    <div className="landing-page">
      <SiteHeader>
        <Brand href="/" />
        <nav aria-label="Main navigation" className="flex items-center gap-5 sm:gap-8">
          <a href="#workflow" className="hidden text-sm text-zinc-400 hover:text-zinc-100 sm:inline">How it works</a>
          <Link href="/login" className="cw-button cw-button-secondary">Sign in</Link>
        </nav>
      </SiteHeader>

      <main>
        <section className="landing-wrap landing-hero" aria-labelledby="landing-title">
          <div className="landing-hero-copy">
            <h1 id="landing-title">Run your coding agents in the cloud.</h1>
            <p>
              Give your coding agent a GitHub task, watch it work in an isolated
              Linux sandbox, and review the changes before you merge.
            </p>
            <a href="/api/auth/github" className="cw-button cw-button-primary">
              <GitHubLogo className="size-4" />
              Get started with GitHub
              <ArrowRight size={16} />
            </a>
          </div>
          <WorkspacePreview />
        </section>

        <section className="landing-wrap landing-providers" aria-labelledby="providers-title">
          <div>
            <h2 id="providers-title">Use the account you already have</h2>
            <p>Use a subscription, connect an API key, or sign in to Google for each Antigravity task.</p>
          </div>
          <ul>
            <li><ProviderIcon provider="codex" size={22} /> OpenAI Codex</li>
            <li><ProviderIcon provider="claude" size={22} /> Claude Agent</li>
            <li><ProviderIcon provider="opencode" size={22} /> OpenCode</li>
            <li><ProviderIcon provider="grok-build" size={22} /> Grok Build</li>
            <li><ProviderIcon provider="antigravity" size={22} /> Google Antigravity</li>
          </ul>
        </section>

        <section id="workflow" className="landing-wrap landing-workflow" aria-labelledby="workflow-title">
          <h2 id="workflow-title">From prompt to pull request</h2>
          <ol>
            {workflow.map(({ icon: Icon, title, description }) => (
              <li key={title}>
                <Icon size={20} className="text-accent" />
                <div>
                  <h3>{title}</h3>
                  <p>{description}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </main>

      <footer className="landing-wrap landing-footer">
        <Brand href="/" />
        <Link href="/login" className="text-sm text-zinc-400 hover:text-zinc-100">Sign in</Link>
      </footer>
    </div>
  );
}
