# Grok Build in Cloud Worker

## Connect an account

Open **Settings → Providers → Grok Build**, select **Sign in with Grok Build**, and follow **Continue to Grok Build**. Approve Cloud Worker in the browser, then return to the dashboard. The sign-in page may use cursor.com because [Cursor became Grok Build](https://grok.com/news/cursor-is-now-grok-build).

The [official TypeScript SDK](https://docs.grok.com/build/agents-window/sdk/typescript) creates a user key named Cloud Worker. Its default lifetime is 90 days. The key uses the signed-in user's plan. No xAI API key, hosted agent or second repository installation is required. The control plane handles login and model discovery. The coding agent runs inside the task's E2B VM.

Choose Grok Build and an available model in the composer. Cloud Worker shows the intersection of the account's SDK catalog and the [included models](https://docs.grok.com/build/agents-window/models-and-pricing) listed in [the task contract](../packages/shared/src/task.ts). The initial list covers Grok 4.7, 4.6, 4.5 and Composer 2.5. Account limits and overage settings still apply. Automatic routing, third-party models, custom reasoning settings, personal skills and MCP servers are excluded for this provider.

**Disconnect** removes the stored connection in Cloud Worker. A turn already running may finish. Further prompts require a valid connection and queued turns stop if the account changes. To invalidate a key at the provider, revoke it in the [Grok Build dashboard](https://grok.com/dashboard). Reconnecting can create another key.

## Operator notes

- Use the existing E2B and GitHub configuration. No database migration is required. The Postgres repository encrypts the credential using the server's encryption key. Use a stable `ENCRYPTION_KEY` for persisted connections. The development memory repository loses credentials on restart.
- The [login handler](../apps/server/src/auth/grok-build.ts) uses `Cursor.auth.login` with browser launch and SDK disk storage disabled. The browser gets a time-limited login URL. The server stores the key and expiry under the authenticated user only. Pending sign-ins are process-local, so route polling to the same server instance.
- The [worker](../apps/server/src/queue/task-worker.ts) checks the owner's connection at each turn. It creates a private E2B VM with host-level egress restrictions for link-local and private networks. GitHub credentials go into scoped Git command headers. The checkout has a clean remote.
- The [bootstrap](../packages/sandbox/src/agent/install-grok-build.sh) targets the default Linux x86-64 E2B image. Set `GROK_BUILD_E2B_TEMPLATE` to select another compatible image. It needs a user named `user`, curl, tar, OpenSSL, and Bubblewrap or apt access to install it. Setup downloads pinned, digest-verified packages including Node 24 and `@cursor/sdk` 1.6.1. Keep the server dependency, runner and digests in sync when upgrading.
- The [adapter](../packages/sandbox/src/grok-build.ts) checks Bubblewrap and SDK startup before sending a key. The SDK process receives the reusable user key over stdin and holds it in memory. This requires trust in the SDK and VM. The key stays out of environment variables, command arguments, prompts and checkout files. The [runner](../packages/sandbox/src/agent/grok-build-runner.mjs) disables ambient settings, limits tools and enables SDK sandboxing. Shell network access may be limited, including during package installation.
- Each warm turn resumes the exact local SDK agent. Missing checkpoints trigger a fresh conversation in the same workspace before submission. A submitted prompt is never automatically retried. Cold resumes use the verified remote commit and reconstructed chat context. Cloud Worker owns commits, review and PR publication.
- Structured events carry tool activity, final text and SDK-reported usage. The server omits dollar estimates for Grok Build.

## Verification

Run `pnpm typecheck`, `pnpm --filter web lint`, `pnpm --filter web build` and `bun test packages/shared/src packages/sandbox/src apps/server/src`. Tests use SDK fixtures for authorization, account isolation, expiry, model filtering, cancellation, resume, queued turns, usage and review.

For an end-to-end check with an approved subscription, use a disposable repository and a model from the account catalog. Request a small file edit and test, then queue a second prompt that relies on the first turn. Verify the timeline, cumulative diff, same branch and usage. Disconnect the account and confirm no further turn starts. Revoke the test key in the provider dashboard.
