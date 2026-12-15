"use client";

import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import type { SkillBundle, SkillChange, SkillList } from "@cloud-worker/shared";
import { skillLibrary } from "../lib/api";
import { reviewSkillFolder } from "../lib/skill-import";

function message(error: unknown) {
  return error instanceof Error ? error.message : "Could not load skills. Try again.";
}

export function SkillSettings() {
  const picker = useRef<HTMLInputElement>(null);
  const [library, setLibrary] = useState<SkillList | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<string[]>([]);
  const [pending, setPending] = useState<SkillBundle[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    skillLibrary()
      .then((data) => { if (active) setLibrary(data); })
      .catch((err) => { if (active) setError(message(err)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  function resetReview() {
    setPending([]);
    setSelected([]);
    setIssues([]);
    setError("");
    setRemoving(null);
  }

  async function review(files: File[]) {
    resetReview();
    setBusy(true);
    try {
      const result = await reviewSkillFolder(files);
      setIssues(result.issues);
      setPending(result.skills);
      setSelected(result.skills.filter((item) => !library?.skills.some((s) => s.name === item.name)).map((s) => s.name));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function save(change: SkillChange) {
    setBusy(true);
    setError("");
    try {
      setLibrary(await skillLibrary(change));
      resetReview();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 text-xs text-zinc-400" aria-busy={busy}>
      <input
        ref={picker} type="file" multiple hidden {...{ webkitdirectory: "" }}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) void review(files);
        }}
      />
      {!pending.length && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-medium text-foreground">Personal library</h4>
          <button type="button" className="cw-button cw-button-secondary text-xs" disabled={busy || !library} onClick={() => picker.current?.click()}>
            Choose folder
          </button>
        </div>
      )}
      {busy && !library && <p role="status">Loading skills…</p>}
      {error && <p role="alert" className="break-words text-rose-300">{error}</p>}
      {issues.length > 0 && (
        <ul className="space-y-1 break-words text-amber-300" role="status">
          {issues.map((issue) => <li key={issue}>{issue}</li>)}
        </ul>
      )}
      {pending.length && library ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-medium text-foreground">Review import</h4>
            <div className="flex items-center gap-2">
              <button type="button" className="cw-button cw-button-secondary text-xs" disabled={busy} onClick={resetReview}>Cancel</button>
              <button type="button" className="cw-button cw-button-primary text-xs" disabled={busy || !selected.length}
                onClick={() => save({
                  revision: library.revision, action: "import",
                  skills: pending.filter((skill) => selected.includes(skill.name)).map(({ name, files }) => ({
                    files, enabled: library.skills.find((skill) => skill.name === name)?.enabled ?? true,
                  })),
                })}>
                Import selected
              </button>
            </div>
          </div>
          <p className="leading-relaxed">
            Review files before uploading. Agents can read these files and run their scripts. Import only trusted skills without secrets.
          </p>
          <p>{selected.length} of {pending.length} selected</p>
          <ul className="cw-settings-list">
            {pending.map(({ name, description, files }) => (
              <li key={name} className="px-3 py-3 sm:px-4">
                <label className="flex cursor-pointer items-start gap-3">
                  <input type="checkbox" className="mt-0.5 accent-accent" disabled={busy}
                    checked={selected.includes(name)}
                    onChange={(event) => setSelected(event.target.checked ? [...selected, name] : selected.filter((id) => id !== name))} />
                  <span className="min-w-0 break-words">
                    <span className="font-mono text-zinc-100">{name}</span>
                    {library.skills.some((s) => s.name === name) && <span className="ml-2 text-amber-300">Replaces existing skill</span>}
                    <span className="mt-1 block leading-relaxed">{description}</span>
                  </span>
                </label>
                <details className="ml-6 mt-1.5">
                  <summary className="cursor-pointer text-accent">{files.length} {files.length === 1 ? "file" : "files"}</summary>
                  {files.map(({ path }) => <div className="mt-1 break-all font-mono text-[11px]" key={path}>{path}</div>)}
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : library && (
        <>
          {library.skills.length > 0 ? (
            <ul className="cw-settings-list">
              {library.skills.map(({ name, description, fileCount, enabled }) => (
                <li key={name} className="px-3 py-3 sm:px-4">
                  <div className="flex items-center gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                      <input type="checkbox" aria-label={`Enable ${name}`} className="accent-accent" checked={enabled} disabled={busy}
                        onChange={() => save({ revision: library.revision, action: "toggle", name, enabled: !enabled })} />
                      <span className="break-all font-mono text-zinc-100">{name}</span>
                    </label>
                    {removing === name ? (
                      <>
                        <button type="button" className="cursor-pointer hover:text-foreground" disabled={busy} onClick={() => setRemoving(null)}>Cancel</button>
                        <button type="button" className="cursor-pointer text-rose-300" disabled={busy}
                          onClick={() => save({ revision: library.revision, action: "remove", name })}>Remove</button>
                      </>
                    ) : (
                      <>
                        <span className="shrink-0">{fileCount} {fileCount === 1 ? "file" : "files"}</span>
                        <button type="button" className="cw-icon-button hover:text-rose-300" disabled={busy} aria-label={`Remove ${name}`}
                          onClick={() => setRemoving(name)}><Trash2 aria-hidden="true" size={14} /></button>
                      </>
                    )}
                  </div>
                  <p className="ml-6 break-words leading-relaxed">{description}</p>
                </li>
              ))}
            </ul>
          ) : (
            <div className="rounded-lg border border-line bg-panel p-4">
              <p className="text-sm font-medium text-foreground">No skills imported yet</p>
              <p className="mt-1 leading-relaxed">
                Choose a folder containing <code>SKILL.md</code> or a directory of skill folders such as <code>~/.codex/skills</code> or <code>~/.claude/skills</code>.
              </p>
            </div>
          )}
          <p className="leading-relaxed">Reimport a folder to update its skills. Changes apply to new tasks.</p>
          <p className="text-[11px] leading-relaxed">Up to 64 skills, 256 files and 4 MiB total. Each file can be up to 1 MiB.</p>
        </>
      )}
    </div>
  );
}
