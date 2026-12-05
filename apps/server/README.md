# server

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

## Claude inference

Set `APP_URL` to an HTTPS origin reachable from E2B, or set `CLAUDE_PROXY_URL`
to the worker's HTTPS origin. Route `/api/worker/claude/*` to the same control-plane
process that executes the task. For local development, this requires a reachable
HTTPS reverse proxy or tunnel. Preserve the Authorization header, stream
responses, and allow connections to stay open for the duration of the turn.
Claude tasks use E2B's `code-interpreter-v1` template to give the native SDK
installation enough memory.

The control plane uses each user's Claude Console API key to forward inference.
E2B receives a credential scoped to the Messages and token-counting endpoints
for the active turn. It expires with the turn and is revoked on cancellation.

This project was created using `bun init` in bun v1.4.2. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.
