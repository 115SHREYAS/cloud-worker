"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Pencil, Plus, Server, Trash2, Upload } from "lucide-react";
import {
  McpAuthSchema, McpConnectionSchema, type McpChange, type McpConnection, type McpDiscovery, type McpLibrary,
} from "@cloud-worker/shared";
import { mcpLibrary } from "../lib/api";
import { WorkspaceSelect } from "./WorkspaceSelect";
import type { importMcpConnections } from "../lib/mcp-import";

const blank: McpConnection = { name: "", url: "", auth: "none" };
const context7 = { ...blank, name: "context7", url: "https://mcp.context7.com/mcp" };
const field = "mt-1.5 block h-9 w-full min-w-0 rounded-lg border border-line bg-panel px-3 text-sm text-foreground outline-none focus:border-accent";
const secondary = "cw-button cw-button-secondary text-xs";
const primary = "cw-button cw-button-primary text-xs";
const message = (error: unknown) => error instanceof Error ? error.message : "Could not update MCP servers.";
type Draft = McpConnection & { id?: string };

function ServerEditor({ initial, library, onClose, onSave }: {
  initial: Draft;
  library: McpLibrary;
  onClose: () => void;
  onSave: (library: McpLibrary) => void;
}) {
  const existing = library.servers.find((server) => server.id === initial.id);
  const [draft, setDraft] = useState<McpConnection>({ name: initial.name, url: initial.url, auth: initial.auth });
  const [secret, setSecret] = useState("");
  const [tools, setTools] = useState<McpDiscovery["tools"] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reuse = existing && draft.auth === existing.auth && draft.url === existing.url;

  function change(update: Partial<McpConnection>) {
    setDraft({ ...draft, ...update });
    if (update.url !== undefined || update.auth !== undefined) setSecret("");
    setTools(null);
    setError("");
  }

  async function submit() {
    setError("");
    const valid = McpConnectionSchema.safeParse(draft);
    if (!valid.success) return setError(valid.error.issues[0]?.message ?? "Check your settings.");
    const data = { ...valid.data, revision: library.revision, id: existing?.id, secret: secret || undefined };
    setBusy(true);
    try {
      if (!tools) {
        const result = await mcpLibrary({ ...data, action: "test" });
        setTools(result.tools);
        setSelected(result.tools.filter(({ name }) => reuse && existing.allowedTools.includes(name)).map(({ name }) => name));
      } else {
        onSave(await mcpLibrary({ ...data, action: "save", enabled: existing?.enabled ?? true, allowedTools: selected }));
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-medium text-foreground">{existing ? "Edit server" : "Add server"}</h4>
        <button type="button" className="cursor-pointer hover:text-foreground" onClick={onClose}>Cancel</button>
      </div>
      <label className="block">Server name
        <input className={field} value={draft.name} maxLength={32} placeholder="docs"
          onChange={(event) => change({ name: event.target.value })} />
      </label>
      <label className="block">Streamable HTTP endpoint
        <input className={field} value={draft.url} placeholder="https://example.com/mcp" type="url" autoComplete="off"
          onChange={(event) => change({ url: event.target.value.trim() })} />
      </label>
      <div>Authentication
        <WorkspaceSelect className="mt-1.5 w-full" label="Authentication" value={draft.auth} disabled={busy}
          onChange={(auth) => change({ auth: McpAuthSchema.parse(auth) })}
          choices={[
            { value: "none", label: "None" },
            { value: "bearer", label: "Bearer token" },
            { value: "x-api-key", label: "X-API-Key" },
            { value: "context7_api_key", label: "Context7 API key" },
          ]} />
      </div>
      {draft.auth !== "none" && (
        <label className="block">Credential
          <input type="password" autoComplete="new-password" className={field} value={secret} maxLength={4096}
            placeholder={reuse ? "Leave blank to keep the current credential" : "Enter token or API key"}
            onChange={(event) => { setSecret(event.target.value.trim()); setTools(null); }} />
        </label>
      )}
      {tools ? (
        <div className="space-y-3">
          <div role="status" className="flex items-center gap-2 text-accent">
            <Check size={14} /> Connected · {selected.length} of {tools.length} tools selected
          </div>
          {tools.length === 0 ? <p>This server offered no tools.</p> : (
            <>
              <p className="leading-relaxed">Agents can send repository data and take actions with these tools without further confirmation. Select only tools you trust.</p>
              <ul className="cw-settings-list max-h-56 overflow-y-auto">
                {tools.map(({ name, description }) => (
                  <li key={name}>
                    <label className="flex cursor-pointer items-start gap-3 p-3">
                      <input type="checkbox" className="mt-0.5 accent-accent" checked={selected.includes(name)}
                        onChange={(event) => setSelected(event.target.checked ? [...selected, name] : selected.filter((id) => id !== name))} />
                      <span className="min-w-0 break-words">
                        <span className="font-mono text-foreground">{name}</span>
                        {description && <span className="mt-1 block leading-relaxed">{description}</span>}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ) : <p className="leading-relaxed">Testing sends your credential to this endpoint to discover its tools. Use a trusted server and keep secrets out of the URL.</p>}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {tools && <button className={secondary} type="button" onClick={() => { setTools(null); setError(""); }}>Back</button>}
        <button className={primary} type="button" onClick={submit}
          disabled={!draft.name || !draft.url || (draft.auth !== "none" && !secret && !reuse) || (!!tools && !selected.length)}>
          {busy && <Loader2 size={14} className="animate-spin" />}
          {tools ? "Save server" : "Test connection"}
        </button>
      </div>
    </fieldset>
  );
}

export function McpSettings() {
  const [library, setLibrary] = useState<McpLibrary | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [review, setReview] = useState<ReturnType<typeof importMcpConnections> | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    mcpLibrary().then((data) => { if (active) setLibrary(data); })
      .catch((err) => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, []);

  async function update(change?: Extract<McpChange, { action: "toggle" | "remove" }>) {
    setBusy(true);
    setError("");
    try {
      setLibrary(await mcpLibrary(change));
      setRemoving(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function read(file: File) {
    setError("");
    try {
      if (file.size > 1024 * 1024) throw new Error("Choose a config file smaller than 1 MiB.");
      const { importMcpConnections } = await import("../lib/mcp-import");
      setReview(importMcpConnections(await file.text(), file.name.toLowerCase().endsWith(".toml")));
    } catch (err) {
      setError(message(err));
    }
  }

  function edit(server: Draft) {
    setError("");
    setRemoving(null);
    setDraft(server);
  }

  return (
    <div className="space-y-4 text-xs text-zinc-400">
      {error && <p role="alert" className="text-rose-300">{error} <button className="cursor-pointer text-accent" onClick={() => update()}>Reload</button></p>}
      {!library ? (!error && <p role="status">Loading servers…</p>) : draft ? (
        <ServerEditor initial={draft} library={library} onClose={() => setDraft(null)}
          onSave={(data) => {
            setLibrary(data);
            setDraft(null);
            if (review) {
              const connections = review.connections.filter((entry) => entry !== draft);
              setReview(connections.length ? { ...review, connections } : null);
            }
          }} />
      ) : review ? (
        <>
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-medium text-foreground">Review import</h4>
            <button type="button" className={secondary} onClick={() => setReview(null)}>Done</button>
          </div>
          <p>Review and test each connection. Credentials stay in your local file.</p>
          {!!review.skipped && <p className="text-amber-300">Skipped {review.skipped} unsupported entries.</p>}
          <ul className="cw-settings-list">
            {review.connections.map((connection) => (
              <li key={connection.name + connection.url} className="flex items-center gap-2 p-3">
                <div className="min-w-0 flex-1 break-all"><strong className="text-foreground">{connection.name}</strong><p>{connection.url}</p></div>
                <button type="button" className={secondary} onClick={() => edit(connection)}>Review</button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <fieldset className="min-w-0 space-y-4" disabled={busy}>
          <input hidden ref={picker} type="file" accept=".json,.toml" onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void read(file);
          }} />
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="mr-auto text-sm font-medium text-foreground">Connections</h4>
            <button type="button" className={secondary} onClick={() => picker.current?.click()}><Upload size={14} /> Import</button>
            <button type="button" className={primary} onClick={() => edit(blank)}><Plus size={14} /> Add server</button>
          </div>
          {library.servers.length > 0 ? (
            <ul className="cw-settings-list">
              {library.servers.map((server) => (
                <li key={server.id} className="flex items-center gap-2 p-3 sm:p-4">
                  <input type="checkbox" className="accent-accent" aria-label={`Enable ${server.name}`} checked={server.enabled}
                    onChange={() => update({ revision: library.revision, action: "toggle", id: server.id, enabled: !server.enabled })} />
                  <div className="min-w-0 flex-1">
                    <p className="break-all font-mono text-foreground">{server.name}</p>
                    <p className="mt-1 truncate">{new URL(server.url).hostname} · {server.allowedTools.length} selected</p>
                  </div>
                  {removing === server.id ? (
                    <>
                      <button type="button" className="cursor-pointer" onClick={() => setRemoving(null)}>Cancel</button>
                      <button type="button" className="cursor-pointer text-rose-300" onClick={() => update({ action: "remove", id: server.id, revision: library.revision })}>Remove</button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="cw-icon-button" aria-label={`Edit ${server.name}`} onClick={() => edit(server)}><Pencil size={14} /></button>
                      <button type="button" className="cw-icon-button hover:text-rose-300" aria-label={`Remove ${server.name}`} onClick={() => setRemoving(server.id)}><Trash2 size={14} /></button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex items-start gap-3 rounded-lg border border-line bg-panel p-4">
              <Server size={16} className="mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-foreground">No servers connected</p>
                <p className="mt-1 leading-relaxed">Add an HTTPS server or import settings from an MCP JSON file or Codex config.toml.</p>
                <button type="button" className="mt-3 cursor-pointer text-accent hover:underline" onClick={() => edit(context7)}>Try Context7 for library documentation</button>
              </div>
            </div>
          )}
          <p className="leading-relaxed">Enabled servers are selected for new tasks. Editing, disabling or removing a server stops further calls from existing tasks.</p>
        </fieldset>
      )}
    </div>
  );
}
