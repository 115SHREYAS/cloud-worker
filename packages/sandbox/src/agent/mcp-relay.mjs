// Stateless Streamable HTTP for the local harnesses. Only discovery and tool
// calls cross the E2B channel. The VM never receives an upstream credential.
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const pending = new Map();
let sequence = 0;
const relay = createServer(async (req, res) => {
  const [empty, key, name, ...extra] = req.url.split("/");
  if (empty || key !== process.env.CW_MCP_KEY || !name || extra.length || req.headers.origin) {
    return res.writeHead(403).end();
  }
  if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
  if (pending.size >= 12) return res.writeHead(429).end();
  let message;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 128 * 1024) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    message = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return res.writeHead(400).end();
  }
  if (message?.jsonrpc !== "2.0") return res.writeHead(400).end();
  const { id, method, params } = message;
  if (id === undefined) return res.writeHead(202).end();
  const reply = (payload) => res.writeHead(200, { "Content-Type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
  if (method === "initialize") {
    const version = params?.protocolVersion;
    return reply({ result: {
      protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26"].includes(version) ? version : "2025-11-25",
      capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" },
    } });
  }
  if (method === "ping") return reply({ result: {} });
  if (method !== "tools/list" && method !== "tools/call") {
    return reply({ error: { code: -32601, message: "Method unavailable" } });
  }
  const requestId = ++sequence;
  const timer = setTimeout(() => res.destroy(), 50_000);
  pending.set(requestId, reply);
  res.once("close", () => {
    clearTimeout(timer);
    if (pending.delete(requestId)) console.log(JSON.stringify({ id: requestId, cancel: true }));
  });
  console.log(JSON.stringify({ id: requestId, server: name, method, tool: params?.name, args: params?.arguments }));
});
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, ...payload } = JSON.parse(line);
  const reply = pending.get(id);
  if (!reply) return;
  pending.delete(id);
  reply(payload);
});
lines.once("close", () => process.exit(0));
relay.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: relay.address().port })));
