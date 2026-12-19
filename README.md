# ![Cloud Worker — Cloud coding agents for GitHub](docs/cloud-worker.svg)

<p align="center">
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#run-your-first-task">First task</a> &nbsp;·&nbsp;
  <a href="#providers">Providers</a> &nbsp;·&nbsp;
  <a href="#personal-skills">Skills</a> &nbsp;·&nbsp;
  <a href="#mcp-servers">MCP servers</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#development">Development</a>
</p>

**Cloud Worker** runs Codex, Claude Code, OpenCode, Grok Build, or Google Antigravity on your GitHub repository in an isolated E2B microVM. Watch the terminal, review the diff, and ask for changes on the same branch.

## How it works

| You | Cloud Worker |
| --- | --- |
| **Start a task** · “Fix the retry logic when checkout times out.” | Clones your chosen branch into a Linux sandbox and streams the agent’s work to the dashboard. |
| **Queue a follow-up** · “Add a test that checks the retry uses the original request ID.” | Runs the next prompt as soon as the current turn finishes, keeping the workspace and branch. |
| **Review the result** · Inspect the diff and test output. | Pushes changes to the chat’s branch. You choose when to open a pull request. |

After a successful turn, the sandbox stays warm for up to **10 minutes**. Send another prompt to resume immediately, or select **Finish session** to release it. The entire session, including idle time, lasts at most **55 minutes**.

## Quick start

Install **Node.js 22.13+**, **pnpm 11.22.0**, and **Bun 1.2+**, then clone the repository and start both services.

```sh
git clone https://github.com/115SHREYAS/cloud-worker.git
cd cloud-worker
pnpm install
pnpm dev
```

Open the [dashboard](http://localhost:3000) and check the [API health endpoint](http://localhost:3001/health). A healthy server returns `"status": "ok"`.

You can explore the landing page and check the API without a `.env` file or Docker. Development defaults to in-memory storage, so restarting the server clears tasks and provider connections.

## Run your first task

Create a `.env` file at the repository root. Use [the environment example](.env.example) as a reference and add only the settings you need. Restart `pnpm dev` after changing them.

| Integration | Environment variables | Local setup |
| --- | --- | --- |
| Dashboard | `APP_URL` | Set to `http://localhost:3000`. |
| GitHub sign-in | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Set the OAuth callback URL to `http://localhost:3000/api/auth/callback/github`. |
| GitHub App | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | Set the setup URL to `http://localhost:3000/api/github/setup`. Grant read and write access to **Contents** and **Pull requests**. |
| Sandbox | `E2B_API_KEY` | Use your E2B key to provision the task’s microVM. |

1. Sign in with GitHub and install the app on your personal account. Select a repository you own.
2. Connect a [provider](#providers) during onboarding or under **Settings → Provider**.
3. Choose a repository, base branch, and model. Describe the change and how the agent should test it.
4. Open **Changes** to review the saved diff. Select a line number to reference it in your feedback. Send follow-ups during the warm session or finish and come back later.
5. Use **Request changes** after expiry to start a fresh sandbox on the same pushed branch. Cloud Worker passes recent chat context to the agent. If you already opened a PR, confirm that new pushes should update it.
6. Choose **Create PR** in Changes, edit the title and description, and optionally mark it as a draft. Reviewing and publishing work without a running VM. PostgreSQL keeps reviews across server restarts.

> [!TIP]
> Start with a test repository. Pushed branches are visible to repository readers and can trigger push workflows before a PR is opened.

## Mobile web app

Open the HTTPS dashboard in Chrome on Android and choose **Install app** or **Add to Home screen** from the browser menu. On iPhone or iPad, open it in Safari and choose **Share → Add to Home Screen**. Open Cloud Worker from its new icon.

Enable alerts from **Settings → Account → Task notifications** on each device. Alerts cover turns ready for follow-up, completed tasks, and failed tasks. Tapping an alert opens the task. On iOS and iPadOS, notifications require version 16.4 or later and the installed Home Screen app.

To enable alerts on a deployment, generate a VAPID key pair once with `pnpm --filter @cloud-worker/server exec web-push generate-vapid-keys`. Set `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, and `WEB_PUSH_SUBJECT` on the control plane. Use a contact such as `mailto:admin@example.com` for the subject. Keep the key pair across deploys and use PostgreSQL to keep device subscriptions across restarts. The dashboard and live task streams need a network connection.

## Personal skills

Open **Settings → Skills → Choose folder**. Pick one skill folder or your local `~/.agents/skills`, `~/.codex/skills` or `~/.claude/skills` directory. Review the file lists, select the skills you trust, then click **Import selected**. Reimport a folder to update it. A matching name replaces the saved version only when selected.

Each folder needs a UTF-8 `SKILL.md` with YAML frontmatter and instructions. For example, save this as `review-tests/SKILL.md`.

```markdown
---
name: review-tests
description: Use when reviewing a change to check whether tests cover its failure cases.
---
Read the diff and the affected tests. Identify one missing failure case and explain how to reproduce it.
```

Try `$review-tests Check this patch` with Codex or `/review-tests Check this patch` with Claude. The [Codex harness](https://developers.openai.com/codex/skills/) and [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/skills) can also choose skills by description. They load instructions on demand and can read bundled scripts, references and assets. Tools, credentials and dependencies on your laptop stay local.

- **Scope.** Enabled skills are available to new Codex and Claude tasks submitted through the dashboard or task API. OpenCode and GitHub webhook tasks skip personal skills. Warm follow-ups keep the installed files. If a saved library changes before a queued task loads it, restart that task to use the new version.
- **Privacy.** Only import files you trust and remove secrets first. Every enabled file is accessible to the agent and processes in the task VM. Scripts can run there. Files live outside the git checkout under `/home/user/.codex/skills` or `/home/user/.claude/skills`. The server encrypts each account’s library with `ENCRYPTION_KEY`. In-memory development libraries disappear on restart.
- **Limits.** Each account can store 64 skills, 256 files and 4 MiB in total, with at most 1 MiB per file. The importer skips hidden files, dependency folders and Python caches. It reads the selected folder once and never watches your computer.

## MCP servers

Open **Settings → MCP servers → Add server**, or choose **Try Context7** to try a public documentation server. Enter a public HTTPS Streamable HTTP endpoint, choose authentication, then click **Test connection**. Review the tools, select the ones you trust and click **Save server**. Agents can invoke the selected tools without further confirmation. Calls can share repository data or change external services.

**Import** reads Claude or OpenCode JSON and Codex TOML locally. Review each endpoint and re-enter any credential. The browser sends only the settings you explicitly test or save. Supported authentication options are no authentication, bearer tokens, `X-API-Key` and `CONTEXT7_API_KEY`. Local commands, legacy SSE endpoints, OAuth flows, custom ports and URL query parameters are unsupported.

- Cloud Worker stores up to 12 servers per account in the encrypted PostgreSQL `mcp_libraries` table. Keep `ENCRYPTION_KEY` stable across restarts. In-memory development settings survive VM replacement and disappear when the server restarts.
- New Codex, Claude and OpenCode tasks start with enabled servers selected. Click a server in the composer to exclude it. API clients can omit `mcpServers` for the defaults, send an empty array for no access, or send selected `{ id, version }` pairs from `GET /api/mcp`. GitHub webhook tasks receive no personal servers.
- Each turn connects through a temporary VM relay. Upstream credentials stay on the control plane. Only the selected tools are visible, and a new tool requires fresh approval. Editing, disabling or removing a server blocks subsequent calls from existing tasks. An in-flight call may still finish.
- If a server is unavailable, the task can continue without it. The timeline shows connection status and tool names. Agents can use tool results in their responses.

## Providers

| Agent | Sign in | API key |
| --- | --- | --- |
| **Codex** | Approve a device code with ChatGPT. | OpenAI API key |
| **Claude Code** | Sign in inside the sandbox and start the task within 10 minutes. The login covers that task and its follow-ups. | Claude Console API key |
| **OpenCode** | Approve a device code and choose an OpenCode Go workspace. | OpenCode workspace API key |
| **[Grok Build](docs/grok-build-integration.md)** | Approve Cloud Worker in your browser to use available subscription models. | No manual key |
| **Google Antigravity** | Sign in with Google when the task starts. | No manual key |

<details>
<summary><strong>Optional native OpenCode Go runtime</strong></summary>

OpenCode tasks require a connected GitHub repository. For the native OpenCode Go runtime, build the 1 GiB E2B template with `E2B_API_KEY` set.

```sh
bun packages/sandbox/src/build-opencode-template.ts
```

Save the printed `OPENCODE_E2B_TEMPLATE` value in `.env`. Set `OPENCODE_PROXY_URL` to the HTTPS address the sandbox can use to reach the control plane if `APP_URL` is local.

</details>

## Architecture

The Bun server manages authentication, scheduling, and GitHub access. The agent edits files and runs commands inside the microVM. The dashboard receives live updates over Server-Sent Events (SSE).

| Workspace | Responsibility |
| --- | --- |
| [`apps/web`](apps/web) | Next.js dashboard, task history, live terminal, and diff viewer |
| [`apps/server`](apps/server) | Bun HTTP API, task queue, event streaming, and GitHub integration |
| [`packages/sandbox`](packages/sandbox) | E2B lifecycle, repository setup, and in-VM agent runners |
| [`packages/shared`](packages/shared) | TypeScript types and Zod schemas for tasks, events, and providers |

<details>
<summary><strong>Enable PostgreSQL and Redis locally</strong></summary>

PostgreSQL persists task history and provider connections. Redis powers BullMQ and event delivery. Start both with Docker Compose.

```sh
pnpm docker:up
```

Add `DATABASE_URL` and `REDIS_URL` from [the environment example](.env.example) to your root `.env`. PostgreSQL also requires a stable `ENCRYPTION_KEY` of at least 32 characters. Generate one with `openssl rand -hex 32` and save it before restarting the server.

Run `pnpm docker:down` to stop the services. Docker keeps the data in named volumes.

</details>

### Production database availability

Production requires PostgreSQL. If the provider rejects startup because the account or project exceeded its quota, the server returns HTTP 503 for `/health` and API requests. It retries after 30 seconds and doubles the delay up to five minutes. Workers start only after the database and schema checks pass.

Check usage for the project backing `DATABASE_URL` and restore its quota. Keep the existing database and `ENCRYPTION_KEY` to retain task history and provider connections. If the hosting platform cancelled the rollout, redeploy after access returns. Look for HTTP 200 on `/health`. On Render, configure [HTTP health checks](https://render.com/docs/health-checks) on that path so a listening socket alone does not signal readiness.

## Development

Run these commands from the repository root.

| Command | Purpose |
| --- | --- |
| `pnpm dev:web` / `pnpm dev:server` | Start just the dashboard or API |
| `pnpm typecheck` | Check all four workspaces |
| `bun test ./packages/shared/src` | Test domain contracts and agent event parsing |
| `bun apps/server/src/test-server.ts` | Exercise the API, event stream, and follow-up routes |
| `pnpm --filter web build` | Build the dashboard for production |
