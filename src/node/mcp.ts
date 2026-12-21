import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { McpServerConfig } from "../core/config.ts";
import { expandEnv } from "../core/config.ts";
import { createAbortError, isAbortError, throwIfAborted } from "../core/abort.ts";
import { parseSSE } from "../core/sse.ts";
import type {
  Tool,
  ToolParametersSchema,
  ToolPropertySchema,
  ToolResult,
} from "../core/types.ts";
import { NAME, VERSION } from "../version.ts";

type Env = Record<string, string | undefined>;

const PROTOCOL_VERSION = "2025-06-18";
const CONNECT_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 100_000;
const MAX_TOOL_PAGES = 50;

interface JsonRpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcErrorShape;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpTransport {
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  setProtocolVersion?(version: string): void;
  close(): Promise<void>;
}

export class McpError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== error.message) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

interface TimeoutSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

function createRequestSignal(signal: AbortSignal | undefined, timeoutMs: number): TimeoutSignal {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function stringRecord(
  record: Record<string, string> | undefined,
  env: Env,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!record) return result;
  for (const [key, value] of Object.entries(record)) {
    result[key] = expandEnv(String(value), env) ?? "";
  }
  return result;
}

function buildEnv(baseEnv: Env, extra: Record<string, string> | undefined, env: Env): Env {
  const result: Env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) result[key] = value;
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      result[key] = expandEnv(String(value), env) ?? "";
    }
  }
  return result;
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

// ---------------------------------------------------------------------------
// Stdio transport (newline-delimited JSON-RPC over a child process)
// ---------------------------------------------------------------------------

class StdioTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly label: string;
  private nextId = 1;
  private closed = false;
  private stderrTail = "";
  private closePromise: Promise<void> | undefined;
  private exited = false;

  constructor(
    label: string,
    command: string,
    args: string[],
    options: { cwd?: string; env: Env },
  ) {
    this.label = label;
    const isWindows = process.platform === "win32";
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // On Windows, npm/npx are .cmd shims and need a shell; on Unix we spawn directly.
      shell: isWindows,
      // Put Unix MCP servers in their own process group so close() can stop their children.
      detached: !isWindows,
    });
    this.child.on("error", (error) => {
      this.closed = true;
      this.failAll(
        new Error(`MCP server "${this.label}" failed to start: ${error.message}${this.stderrSuffix()}`),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.closed = true;
      this.rl.close();
      const status = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      this.failAll(
        new Error(`MCP server "${this.label}" exited (${status})${this.stderrSuffix()}`),
      );
    });
    // Ignore EPIPE when the process exits between the writable check and the write.
    this.child.stdin.on("error", () => undefined);
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.handleLine(line));
  }

  private stderrSuffix(): string {
    const text = this.stderrTail.trim();
    if (!text) return "";
    const preview = text.length > 300 ? `...${text.slice(-300)}` : text;
    return `: ${preview}`;
  }

  private failAll(error: Error): void {
    for (const entry of [...this.pending.values()]) entry.reject(error);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Some servers log to stdout; ignore non-JSON lines.
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const raw of messages) {
      if (typeof raw !== "object" || raw === null) continue;
      const message = raw as JsonRpcMessage;
      if (message.method !== undefined) {
        // Server-to-client request (for example sampling or roots). Answer politely so it does not hang.
        if (message.id !== undefined && message.id !== null) {
          void this.send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not supported by FreeCode" },
          }).catch(() => undefined);
        }
        continue;
      }
      const rawId = message.id;
      const id =
        typeof rawId === "number"
          ? rawId
          : typeof rawId === "string" && /^\d+$/.test(rawId)
            ? Number(rawId)
            : undefined;
      if (id === undefined) continue;
      const entry = this.pending.get(id);
      if (!entry) continue;
      if (message.error) {
        const text = message.error.message ?? "Unknown MCP error";
        entry.reject(new McpError(`MCP server "${this.label}": ${text}`, message.error.code));
      } else {
        entry.resolve(message.result);
      }
    }
  }

  private send(payload: unknown): Promise<void> {
    if (this.closed || !this.child.stdin.writable) {
      return Promise.reject(
        new Error(`MCP server "${this.label}" is not running${this.stderrSuffix()}`),
      );
    }
    return new Promise((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          reject(new Error(`Failed to write to MCP server "${this.label}": ${error.message}`));
        } else {
          resolve();
        }
      });
    });
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new Error(`MCP server "${this.label}" is not running${this.stderrSuffix()}`),
      );
    }
    try {
      throwIfAborted(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    const id = this.nextId++;
    const timeout = createRequestSignal(signal, REQUEST_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        timeout.cleanup();
        this.pending.delete(id);
      };
      const onAbort = (): void => {
        finish();
        reject(
          timeout.timedOut()
            ? new Error(
                `MCP server "${this.label}" timed out after ${REQUEST_TIMEOUT_MS}ms (${method})`,
              )
            : createAbortError(),
        );
      };
      timeout.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          timeout.signal.removeEventListener("abort", onAbort);
          finish();
          resolve(value);
        },
        reject: (error) => {
          timeout.signal.removeEventListener("abort", onAbort);
          finish();
          const timedOut = timeout.timedOut();
          reject(
            timedOut
              ? new Error(
                  `MCP server "${this.label}" timed out after ${REQUEST_TIMEOUT_MS}ms (${method})`,
                )
              : error,
          );
        },
      });
      if (timeout.signal.aborted) {
        onAbort();
        return;
      }
      this.send({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
        const entry = this.pending.get(id);
        if (entry) entry.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    await this.send(payload);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.closed = true;
      this.failAll(new Error(`MCP server "${this.label}" closed`));
      try {
        this.child.stdin.end();
      } catch {
        // Ignore closed streams.
      }
      // Give the server a moment to exit on EOF (many do), then terminate the process group.
      if (await waitForExit(this.child, 200)) return;
      this.signalChild("SIGTERM");
      if (await waitForExit(this.child, 1000)) return;
      this.signalChild("SIGKILL");
      await waitForExit(this.child, 500);
    })();
    return this.closePromise;
  }

  private signalChild(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (!pid) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall through to the direct child kill.
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // Process may already be gone.
    }
  }
}

// ---------------------------------------------------------------------------
// Streamable HTTP transport
// ---------------------------------------------------------------------------

class HttpTransport implements McpTransport {
  private readonly label: string;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private nextId = 1;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private closed = false;

  constructor(label: string, url: string, headers: Record<string, string>) {
    this.label = label;
    this.url = url;
    this.headers = headers;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = { ...this.headers };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    return headers;
  }

  private headersForFetch(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.requestHeaders(),
    };
  }

  private matchMessage(raw: unknown, expectedId: number): JsonRpcMessage | undefined {
    const messages = Array.isArray(raw) ? raw : [raw];
    for (const item of messages) {
      if (typeof item !== "object" || item === null) continue;
      const message = item as JsonRpcMessage;
      if (message.id === undefined || message.id === null) continue;
      if (String(message.id) === String(expectedId)) return message;
    }
    return undefined;
  }

  private async post(
    payload: unknown,
    expectResponse: boolean,
    signal: AbortSignal | undefined,
  ): Promise<JsonRpcMessage | undefined> {
    if (this.closed) throw new Error(`MCP server "${this.label}" is closed`);
    let response: Response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: this.headersForFetch(),
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new Error(`MCP server "${this.label}" request failed: ${errorMessage(error)}`);
    }
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const preview = body.trim().slice(0, 300);
      throw new Error(
        `MCP server "${this.label}" returned HTTP ${response.status}${preview ? `: ${preview}` : ""}`,
      );
    }
    const expectedId = (payload as { id?: number }).id;
    if (!expectResponse || response.status === 202 || response.status === 204) {
      // Drain the body so the connection can be reused.
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      try {
        for await (const event of parseSSE(response, signal)) {
          if (!event.data.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.data);
          } catch {
            continue;
          }
          if (expectedId === undefined) continue;
          const message = this.matchMessage(parsed, expectedId);
          if (message) return message;
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new Error(`MCP server "${this.label}" SSE stream failed: ${errorMessage(error)}`);
      }
      return undefined;
    }
    const text = await response.text();
    if (!text.trim()) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`MCP server "${this.label}" returned invalid JSON`);
    }
    if (expectedId === undefined) return undefined;
    return this.matchMessage(parsed, expectedId);
  }

  async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const timeout = createRequestSignal(signal, REQUEST_TIMEOUT_MS);
    try {
      let message: JsonRpcMessage | undefined;
      try {
        message = await this.post({ jsonrpc: "2.0", id, method, params }, true, timeout.signal);
      } catch (error) {
        if (timeout.timedOut()) {
          throw new Error(
            `MCP server "${this.label}" timed out after ${REQUEST_TIMEOUT_MS}ms (${method})`,
          );
        }
        throw error;
      }
      if (!message) {
        throw new Error(`MCP server "${this.label}" returned no response for ${method}`);
      }
      if (message.error) {
        const text = message.error.message ?? "Unknown MCP error";
        throw new McpError(`MCP server "${this.label}": ${text}`, message.error.code);
      }
      return message.result;
    } finally {
      timeout.cleanup();
    }
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    const timeout = createRequestSignal(undefined, REQUEST_TIMEOUT_MS);
    try {
      await this.post(payload, false, timeout.signal);
    } finally {
      timeout.cleanup();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.sessionId) return;
    try {
      const response = await fetch(this.url, {
        method: "DELETE",
        headers: this.requestHeaders(),
        signal: AbortSignal.timeout(1000),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // Best-effort session termination.
    }
  }
}

// ---------------------------------------------------------------------------
// MCP client
// ---------------------------------------------------------------------------

export class McpClient {
  private readonly transport: McpTransport;
  readonly serverName: string;

  constructor(serverName: string, transport: McpTransport) {
    this.serverName = serverName;
    this.transport = transport;
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    const result = await this.transport.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: NAME.toLowerCase(), version: VERSION },
      },
      signal,
    );
    const info = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
    const negotiated =
      typeof info.protocolVersion === "string" && info.protocolVersion.length > 0
        ? info.protocolVersion
        : PROTOCOL_VERSION;
    this.transport.setProtocolVersion?.(negotiated);
    await this.transport.notify("notifications/initialized");
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      throwIfAborted(signal);
      const params: Record<string, unknown> = {};
      if (cursor) params.cursor = cursor;
      const result = await this.transport.request("tools/list", params, signal);
      if (typeof result !== "object" || result === null) break;
      const record = result as Record<string, unknown>;
      if (Array.isArray(record.tools)) {
        for (const item of record.tools) {
          if (typeof item !== "object" || item === null) continue;
          const entry = item as Record<string, unknown>;
          if (typeof entry.name !== "string" || entry.name.length === 0) continue;
          const info: McpToolInfo = { name: entry.name };
          if (typeof entry.description === "string") info.description = entry.description;
          if (entry.inputSchema !== undefined) info.inputSchema = entry.inputSchema;
          tools.push(info);
        }
      }
      const next = record.nextCursor;
      if (typeof next !== "string" || next.length === 0 || next === cursor) break;
      cursor = next;
    }
    return tools;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const result = await this.transport.request(
      "tools/call",
      { name: toolName, arguments: args },
      signal,
    );
    return formatToolResult(result);
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}

// ---------------------------------------------------------------------------
// Result formatting and tool wrapping
// ---------------------------------------------------------------------------

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [MCP output truncated]`;
}

export function formatToolResult(raw: unknown): ToolResult {
  if (typeof raw !== "object" || raw === null) {
    return { output: raw === undefined ? "(no output)" : String(raw) };
  }
  const result = raw as Record<string, unknown>;
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      switch (entry.type) {
        case "text":
          if (typeof entry.text === "string") parts.push(entry.text);
          break;
        case "image":
          parts.push(`[image: ${typeof entry.mimeType === "string" ? entry.mimeType : "unknown"}]`);
          break;
        case "audio":
          parts.push(`[audio: ${typeof entry.mimeType === "string" ? entry.mimeType : "unknown"}]`);
          break;
        case "resource": {
          const resource =
            typeof entry.resource === "object" && entry.resource !== null
              ? (entry.resource as Record<string, unknown>)
              : undefined;
          if (resource && typeof resource.text === "string") {
            parts.push(resource.text);
          } else {
            const uri = resource && typeof resource.uri === "string" ? resource.uri : "unknown";
            parts.push(`[resource: ${uri}]`);
          }
          break;
        }
        case "resource_link": {
          const uri = typeof entry.uri === "string" ? entry.uri : "";
          parts.push(`[resource link: ${uri}]`);
          break;
        }
        default:
          try {
            parts.push(JSON.stringify(entry));
          } catch {
            // Ignore unserializable content.
          }
      }
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      // Ignore unserializable content.
    }
  }
  const output = parts.join("\n").trim() || "(no output)";
  const formatted: ToolResult = { output: truncateOutput(output) };
  if (result.isError === true) formatted.isError = true;
  return formatted;
}

export function normalizeParameters(schema: unknown): ToolParametersSchema {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const record = schema as Record<string, unknown>;
  const properties =
    typeof record.properties === "object" &&
    record.properties !== null &&
    !Array.isArray(record.properties)
      ? (record.properties as Record<string, ToolPropertySchema>)
      : {};
  const normalized: Record<string, unknown> = { ...record, type: "object", properties };
  if (Array.isArray(record.required)) {
    normalized.required = record.required.filter((item): item is string => typeof item === "string");
  } else {
    delete normalized.required;
  }
  if (typeof record.additionalProperties !== "boolean") delete normalized.additionalProperties;
  // Preserve additional JSON Schema keywords (anyOf, $defs, ...) that MCP servers may send.
  return normalized as unknown as ToolParametersSchema;
}

function sanitizeNamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "server";
}

export function mcpToolName(serverName: string, toolName: string, used: Set<string>): string {
  const base = `mcp_${sanitizeNamePart(serverName)}_${sanitizeNamePart(toolName)}`.slice(0, 64);
  let name = base;
  let counter = 2;
  while (used.has(name)) {
    const suffix = `_${counter++}`;
    name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  used.add(name);
  return name;
}

function wrapMcpTool(
  serverName: string,
  client: McpClient,
  info: McpToolInfo,
  qualifiedName: string,
): Tool {
  const description = info.description?.trim() || info.name;
  return {
    definition: {
      name: qualifiedName,
      description: `${description} (MCP server: ${serverName})`,
      parameters: normalizeParameters(info.inputSchema),
    },
    permission: "mcp",
    summarize: (args) => {
      const label = `${serverName}/${info.name}`;
      let preview = "";
      try {
        preview = JSON.stringify(args);
      } catch {
        preview = "";
      }
      if (!preview || preview === "{}") return label;
      return preview.length > 80 ? `${label} ${preview.slice(0, 77)}...` : `${label} ${preview}`;
    },
    execute: (args, context) => client.callTool(info.name, args, context.signal),
  };
}

// ---------------------------------------------------------------------------
// Connecting configured servers
// ---------------------------------------------------------------------------

function resolveLocalCommand(
  serverName: string,
  config: McpServerConfig,
  env: Env,
): { command: string; args: string[] } {
  const commandParts = Array.isArray(config.command)
    ? config.command.map((part) => expandEnv(String(part), env) ?? "")
    : config.command !== undefined
      ? [expandEnv(config.command, env) ?? ""]
      : [];
  const command = commandParts[0]?.trim();
  if (!command) {
    throw new Error(`MCP server "${serverName}" has no "command" configured`);
  }
  const args = [
    ...commandParts.slice(1),
    ...(config.args ?? []).map((arg) => expandEnv(String(arg), env) ?? ""),
  ];
  return { command, args };
}

function createTransport(serverName: string, config: McpServerConfig, options: { cwd?: string; env: Env }): McpTransport {
  const type = config.type ?? (config.url ? "remote" : "local");
  if (type === "remote") {
    const url = expandEnv(config.url, options.env)?.trim();
    if (!url) throw new Error(`MCP server "${serverName}" has no "url" configured`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`MCP server "${serverName}" has an invalid url: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`MCP server "${serverName}" url must use http or https`);
    }
    const headers = stringRecord(config.headers, options.env);
    return new HttpTransport(serverName, parsed.toString(), headers);
  }
  const { command, args } = resolveLocalCommand(serverName, config, options.env);
  const childEnv = buildEnv(options.env, config.env, options.env);
  return new StdioTransport(serverName, command, args, { cwd: options.cwd, env: childEnv });
}

export interface McpConnectOptions {
  env?: Env;
  cwd?: string;
  connectTimeoutMs?: number;
}

export interface McpSetup {
  tools: Tool[];
  warnings: string[];
  close: () => Promise<void>;
}

async function connectOne(
  serverName: string,
  config: McpServerConfig,
  options: { cwd?: string; env: Env; timeoutMs: number },
): Promise<{ client: McpClient; tools: McpToolInfo[] }> {
  const transport = createTransport(serverName, config, { cwd: options.cwd, env: options.env });
  const client = new McpClient(serverName, transport);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();
  try {
    await client.initialize(controller.signal);
    const tools = await client.listTools(controller.signal);
    return { client, tools };
  } catch (error) {
    await client.close().catch(() => undefined);
    if (controller.signal.aborted) {
      throw new Error(`timed out after ${options.timeoutMs}ms while connecting`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Connects every enabled MCP server from config and exposes their tools.
 * Connection failures are reported as warnings and never prevent the rest of
 * the agent (or other MCP servers) from working.
 */
export async function connectMcpServers(
  servers: Record<string, McpServerConfig> | undefined,
  options: McpConnectOptions = {},
): Promise<McpSetup> {
  const env = options.env ?? process.env;
  const timeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const entries = Object.entries(servers ?? {}).filter(
    ([, config]) => typeof config === "object" && config !== null && config.enabled !== false,
  );
  if (entries.length === 0) {
    return { tools: [], warnings: [], close: async () => undefined };
  }

  const warnings: string[] = [];
  const tools: Tool[] = [];
  const usedNames = new Set<string>();
  const clients: McpClient[] = [];

  const results = await Promise.all(
    entries.map(async ([serverName, config]) => {
      try {
        const connected = await connectOne(serverName, config, {
          cwd: options.cwd,
          env,
          timeoutMs,
        });
        return { serverName, ...connected };
      } catch (error) {
        warnings.push(`MCP server "${serverName}" unavailable: ${errorMessage(error)}`);
        return null;
      }
    }),
  );

  for (const result of results) {
    if (!result) continue;
    clients.push(result.client);
    for (const info of result.tools) {
      const qualifiedName = mcpToolName(result.serverName, info.name, usedNames);
      tools.push(wrapMcpTool(result.serverName, result.client, info, qualifiedName));
    }
  }

  let closePromise: Promise<void> | undefined;
  return {
    tools,
    warnings,
    close: () => {
      if (!closePromise) {
        closePromise = Promise.all(clients.map((client) => client.close().catch(() => undefined))).then(
          () => undefined,
        );
      }
      return closePromise;
    },
  };
}
