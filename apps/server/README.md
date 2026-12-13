# server

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

## Claude and OpenCode

Open **Settings → Provider**, choose **Connect** or **Update**, then **Subscription**.
Both sign-in options also appear during onboarding.

- **OpenCode Go** uses device approval. Select a workspace with an active Go plan.
  The control plane refreshes the session and lists only tool-capable Go models from
  the [workspace model catalog](https://opencode.ai/docs/console/api/models/).
  The workspace's overage settings still apply. With the in-memory repository,
  restarting the server clears the connection.
- **Claude** starts an empty private E2B sandbox. Follow the sign-in link from
  [Claude Code](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).
  If prompted, enter the one-time code in the sandbox terminal. The browser encrypts
  it for that sandbox. Claude Code keeps the credentials inside the VM.
  Start a Claude task within 10 minutes. Follow-ups reuse that task's VM.
  Each new task needs a fresh sign-in. Sandbox time starts during sign-in.

The **API key** tab is a separate option for Claude Console and OpenCode workspace
keys. Cloud Worker checks model access before saving a key.

### Deployment

Keep login requests and task execution on the same control-plane process.
For OpenCode and Claude API keys, the worker gives the sandbox a per-turn token.
The provider credential stays on the server. Claude subscription tasks run
directly in the signed-in CLI.

OpenCode tasks require a linked GitHub repository. If you configure
`OPENCODE_E2B_TEMPLATE` and an HTTPS worker origin, Go tasks use the native
OpenCode runtime. Route `/api/worker/opencode/*` to that same process.
`OPENCODE_PROXY_URL` overrides the default worker origin. Other OpenCode
tasks use the [Claude Code integration](https://opencode.ai/docs/console/harnesses/claude-code/).

For production, set `APP_URL` or `CLAUDE_PROXY_URL` to an HTTPS origin reachable
from E2B. Route `/api/worker/claude/*` to the process running the task, preserve
the Authorization header and stream responses. With a local HTTP dashboard and
no HTTPS proxy configured, the worker relays requests over E2B's private command
stream. No public tunnel is required.

This project was created using `bun init` in bun v1.4.2. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
