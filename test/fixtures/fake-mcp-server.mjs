// Minimal MCP server over stdio for tests (newline-delimited JSON-RPC 2.0).
import fs from "node:fs";
import readline from "node:readline";

const mode = process.env.FAKE_MCP_MODE ?? "normal";
const logFile = process.env.FAKE_MCP_LOG_FILE;
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

if (mode === "crash") {
  log({ event: "crash" });
  process.stderr.write("fake-mcp-server: intentional crash\n");
  process.exit(3);
}

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);

const tools = [
  {
    name: "echo",
    description: "Echo text back",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "add",
    description: "Add two numbers",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  {
    name: "fail",
    description: "Return an MCP tool error",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "error",
    description: "Return a JSON-RPC error",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Wait before replying",
    inputSchema: {
      type: "object",
      properties: { ms: { type: "integer" } },
      required: ["ms"],
    },
  },
  {
    name: "env",
    description: "Report env and cwd",
    inputSchema: { type: "object", properties: {} },
  },
];

const pageSize = process.env.FAKE_MCP_PAGES === "1" ? 2 : tools.length;
let initialized = false;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  log({ event: "message", method: message.method, params: message.params, id: message.id, cwd: process.cwd() });
  if (mode === "hang") return;

  if (message.method === "initialize") {
    initialized = true;
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (typeof message.id === "undefined") return;
  if (!initialized) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: "Not initialized" } });
    return;
  }

  if (message.method === "tools/list") {
    const start = Number(message.params?.cursor ?? 0) || 0;
    const result = { tools: tools.slice(start, start + pageSize) };
    const next = start + pageSize;
    if (next < tools.length) result.nextCursor = String(next);
    send({ jsonrpc: "2.0", id: message.id, result });
    return;
  }

  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    switch (name) {
      case "echo":
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] },
        });
        break;
      case "add":
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] },
        });
        break;
      case "fail":
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { isError: true, content: [{ type: "text", text: "boom" }] },
        });
        break;
      case "error":
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "tool exploded" },
        });
        break;
      case "slow": {
        const ms = Math.max(0, Number(args.ms) || 0);
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: `slept:${ms}` }] },
          });
        }, ms);
        break;
      }
      case "env":
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  token: process.env.FAKE_TOKEN ?? null,
                  extra: process.env.EXTRA_VAR ?? null,
                  cwd: process.cwd(),
                }),
              },
            ],
          },
        });
        break;
      default:
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        });
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `Method not found: ${message.method}` },
  });
});

const shutdown = () => {
  log({ event: "close" });
  process.exit(0);
};
rl.on("close", shutdown);
process.stdin.on("end", shutdown);
