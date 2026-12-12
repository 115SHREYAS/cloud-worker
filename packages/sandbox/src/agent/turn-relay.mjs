// For local development the VM cannot dial the control plane's localhost.
// Only the turn's Messages traffic travels over the E2B command stream.
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const pending = new Map();
let sequence = 0;
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.headers.authorization !== "Bearer " + process.env.CW_TURN) {
    return res.writeHead(401).end();
  }
  const url = new URL(req.url, "http://localhost");
  if (!["/v1/messages", "/v1/messages/count_tokens"].includes(url.pathname)) return res.writeHead(404).end();
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) return res.writeHead(413).end();
      parts.push(chunk);
    }
  } catch {
    return res.destroy();
  }
  const id = ++sequence;
  pending.set(id, res);
  res.on("close", () => {
    if (pending.delete(id)) console.log(JSON.stringify({ id, cancel: true }));
  });
  console.log(JSON.stringify({
    id, path: url.pathname, beta: url.searchParams.get("beta") === "true",
    version: req.headers["anthropic-version"], features: req.headers["anthropic-beta"],
    body: Buffer.concat(parts).toString("base64"),
  }));
});
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  const response = pending.get(frame.id);
  if (!response) return;
  if (frame.failed) {
    pending.delete(frame.id);
    return response.headersSent ? response.destroy() : response.writeHead(502).end();
  }
  if (frame.status) response.writeHead(frame.status, frame.headers);
  if (frame.data) response.write(Buffer.from(frame.data, "base64"));
  if (frame.end) {
    pending.delete(frame.id);
    response.end();
  }
});
lines.once("close", () => process.exit(0));
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: server.address().port })));
