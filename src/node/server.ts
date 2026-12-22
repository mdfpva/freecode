import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { FreeCodeConfig } from "../core/config.ts";
import { detectDefaultModel } from "../core/config.ts";
import type { AgentEvent, Provider, Session } from "../core/types.ts";
import { runAgent } from "../core/agent.ts";
import { compactSession } from "../core/compaction.ts";
import { NAME, VERSION } from "../version.ts";
import { createNodeRuntime, createNodeTooling } from "./runtime.ts";
import { connectMcpServers } from "./mcp.ts";
import { SUBAGENT_TOOL_DEFINITION } from "../core/tools/subagent.ts";
import { FileSessionStore } from "./session-store.ts";
import { getDataDir } from "./paths.ts";
import { discoverModelOptions, listModelOptions } from "./models.ts";
import { EMBEDDED_WEB_ASSETS } from "./embedded-web.ts";

type Env = Record<string, string | undefined>;

export interface ServerOptions {
  cwd?: string;
  host?: string;
  port?: number;
  cors?: boolean;
  token?: string;
  config?: FreeCodeConfig;
  env?: Env;
  dataDir?: string;
  autoApprove?: boolean;
}

export interface RunningServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

async function findWebRoot(): Promise<string | undefined> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "../web"),
      path.resolve(here, "web"),
      path.resolve(here, "../../dist/web"),
    ];
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(path.join(candidate, "index.html"));
        if (stat.isFile()) return candidate;
      } catch {
        // try next candidate
      }
    }
  } catch {
    // Single-executable/CJS builds may not have import.meta.url; embedded assets are used instead.
  }
  return undefined;
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const maxBytes = 1_000_000;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new HttpError(413, "Request body too large");
    chunks.push(buffer);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function errorPayload(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  const env = options.env ?? process.env;
  const config = options.config ?? {};
  const baseCwd = path.resolve(options.cwd ?? process.cwd());
  const serverCwd = baseCwd;
  const dataDir = options.dataDir ?? getDataDir(env);
  const store = new FileSessionStore(path.join(dataDir, "sessions"));
  const token =
    options.token ?? env.FREECODE_SERVER_TOKEN ?? config.server?.token ?? undefined;
  const cors = options.cors ?? config.server?.cors ?? env.FREECODE_CORS === "1";
  const host = options.host ?? env.FREECODE_HOST ?? config.server?.host ?? "127.0.0.1";
  const port = options.port ?? (env.FREECODE_PORT ? Number(env.FREECODE_PORT) : undefined) ?? config.server?.port ?? 4096;
  const hasEmbeddedWeb = Object.keys(EMBEDDED_WEB_ASSETS).length > 0;
  const webRoot = hasEmbeddedWeb ? undefined : await findWebRoot();
  const hasWeb = hasEmbeddedWeb || Boolean(webRoot);
  const activeSessions = new Set<string>();
  // Share provider instances so transparent account rotation persists across prompt requests.
  const providerCache = new Map<string, Provider>();

  const corsHeaders: Record<string, string> = cors
    ? {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "Content-Type, Authorization",
      }
    : {};

  function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      ...corsHeaders,
    });
    res.end(body);
  }

  function sendText(res: http.ServerResponse, status: number, body: string): void {
    if (res.writableEnded) return;
    res.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      ...corsHeaders,
    });
    res.end(body);
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    if (!hasWeb) {
      sendText(
        res,
        503,
        "FreeCode web UI is not built. Run `npm run build` (or `npm run build:lite` for a single-file executable) in the freecode checkout, or use the API under /api/.\n",
      );
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendText(res, 400, "Bad request\n");
      return;
    }
    if (decoded === "/") decoded = "/index.html";
    const relative = decoded.replace(/^\/+/, "");
    if (relative.split("/").some((segment) => segment === "..")) {
      sendText(res, 403, "Forbidden\n");
      return;
    }
    if (hasEmbeddedWeb) {
      let assetKey = relative;
      if (!(assetKey in EMBEDDED_WEB_ASSETS)) {
        if (!path.posix.extname(assetKey)) {
          assetKey = "index.html";
        } else {
          sendText(res, 404, "Not found\n");
          return;
        }
      }
      const encoded = EMBEDDED_WEB_ASSETS[assetKey]!;
      const content = Buffer.from(encoded, "base64");
      const ext = path.posix.extname(assetKey).toLowerCase();
      const headers: Record<string, string | number> = {
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "content-length": content.length,
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        ...corsHeaders,
      };
      if (!req.method || req.method === "GET" || req.method === "HEAD") {
        res.writeHead(200, headers);
        res.end(req.method === "HEAD" ? undefined : content);
      } else {
        sendText(res, 405, "Method not allowed\n");
      }
      return;
    }
    let filePath = path.resolve(webRoot!, relative);
    const relCheck = path.relative(webRoot!, filePath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      sendText(res, 403, "Forbidden\n");
      return;
    }
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      if (!path.extname(filePath)) {
        filePath = path.join(webRoot!, "index.html");
      } else {
        sendText(res, 404, "Not found\n");
        return;
      }
    }
    let content: Buffer;
    try {
      content = await fs.readFile(filePath);
    } catch {
      sendText(res, 404, "Not found\n");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers: Record<string, string | number> = {
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
      "content-length": content.length,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      ...corsHeaders,
    };
    if (!req.method || req.method === "GET" || req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : content);
    } else {
      sendText(res, 405, "Method not allowed\n");
    }
  }

  async function handlePrompt(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
    query: URLSearchParams,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const prompt = body.prompt;
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new HttpError(400, 'Field "prompt" must be a non-empty string');
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      throw new HttpError(400, 'Field "model" must be a string');
    }
    if (body.auto !== undefined && typeof body.auto !== "boolean") {
      throw new HttpError(400, 'Field "auto" must be a boolean');
    }
    if (body.plan !== undefined && typeof body.plan !== "boolean") {
      throw new HttpError(400, 'Field "plan" must be a boolean');
    }
    const session = await store.load(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (activeSessions.has(sessionId)) {
      throw new HttpError(409, "A prompt is already running for this session");
    }
    // Reserve the session before any further await so concurrent requests cannot both pass the check.
    activeSessions.add(sessionId);

    try {
      const modelRef =
        (typeof body.model === "string" ? body.model : undefined) ?? session.model ?? undefined;
      let runtime;
      try {
        runtime = await createNodeRuntime({
          cwd: session.cwd || serverCwd,
          config,
          env,
          modelRef,
          providerCache,
        });
      } catch (error) {
        throw new HttpError(400, errorPayload(error));
      }

      try {
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });

      const useStream =
        body.stream !== false && query.get("stream") !== "false";

      if (!useStream) {
        try {
          const result = await runAgent(
            {
              provider: runtime.provider,
              model: runtime.model.ref,
              systemPrompt: runtime.systemPrompt,
              tools: runtime.tools,
              session,
              maxSteps: config.agent?.maxSteps,
              maxTokens: config.agent?.maxTokens,
              titleModel: runtime.titleModel,
              compaction: runtime.compaction,
              permission: config.permission,
              autoApprove: body.auto === true || config.autoApprove === true || options.autoApprove === true,
              planMode: body.plan === true,
              saveSession: (updated: Session) => store.save(updated),
              signal: controller.signal,
            },
            prompt,
          );
          sendJson(res, 200, {
            session: result.session,
            finalText: result.finalText,
            stoppedReason: result.stoppedReason,
          });
        } catch (error) {
          sendJson(res, 500, { error: errorPayload(error) });
        }
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders,
      });
      if (typeof res.flushHeaders === "function") res.flushHeaders();

      const writeEvent = (event: AgentEvent): void => {
        if (res.writableEnded) return;
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      };
      const ping = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 15_000);

      try {
        await runAgent(
          {
            provider: runtime.provider,
            model: runtime.model.ref,
            systemPrompt: runtime.systemPrompt,
            tools: runtime.tools,
            session,
            maxSteps: config.agent?.maxSteps,
            maxTokens: config.agent?.maxTokens,
            titleModel: runtime.titleModel,
            compaction: runtime.compaction,
            permission: config.permission,
            autoApprove: body.auto === true || config.autoApprove === true || options.autoApprove === true,
            planMode: body.plan === true,
            saveSession: (updated: Session) => store.save(updated),
            onEvent: writeEvent,
            signal: controller.signal,
          },
          prompt,
        );
      } catch (error) {
        writeEvent({ type: "error", message: errorPayload(error) });
      } finally {
        clearInterval(ping);
      }
      if (!res.writableEnded) res.end();
      } finally {
        await runtime.close();
      }
    } finally {
      activeSessions.delete(sessionId);
    }
  }

  async function handleCompact(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionId: string,
  ): Promise<void> {
    await readJsonBody(req);
    const session = await store.load(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (activeSessions.has(sessionId)) {
      throw new HttpError(409, "A prompt is already running for this session");
    }
    activeSessions.add(sessionId);
    try {
      let runtime;
      try {
        runtime = await createNodeRuntime({
          cwd: session.cwd || serverCwd,
          config,
          env,
          modelRef: session.model ?? undefined,
          providerCache,
        });
      } catch (error) {
        throw new HttpError(400, errorPayload(error));
      }
      try {
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const summaryModel = runtime.compaction.model ?? {
          provider: runtime.provider,
          model: runtime.model.model,
        };
        const result = await compactSession(session, {
          provider: summaryModel.provider,
          model: summaryModel.model,
          keepTokens: runtime.compaction.keepTokens,
          force: true,
          signal: controller.signal,
        });
        if (result.compacted) await store.save(session);
        sendJson(res, 200, {
          session,
          compacted: result.compacted,
          removedMessages: result.removedMessages,
          keptMessages: result.keptMessages,
        });
      } finally {
        await runtime.close();
      }
    } finally {
      activeSessions.delete(sessionId);
    }
  }

  async function handleApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    query: URLSearchParams,
  ): Promise<void> {
    const method = req.method ?? "GET";

    if (pathname === "/health" && method === "GET") {
      sendJson(res, 200, { status: "ok", name: NAME, version: VERSION });
      return;
    }

    if (token) {
      const auth = req.headers.authorization ?? "";
      const provided = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
      if (!provided || !safeCompare(provided, token)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
    }

    if (pathname === "/api/info" && method === "GET") {
      const mcpServers = Object.entries(config.mcp ?? {}).filter(
        ([, entry]) => typeof entry === "object" && entry !== null && entry.enabled !== false,
      ).length;
      sendJson(res, 200, {
        name: NAME,
        version: VERSION,
        cwd: serverCwd,
        defaultModel: detectDefaultModel(config, env) ?? null,
        models: listModelOptions(config, env),
        features: {
          web: hasWeb,
          streaming: true,
          mcp: mcpServers,
          compaction: true,
          modelDiscovery: true,
        },
      });
      return;
    }

    if (pathname === "/api/models" && method === "GET") {
      const refresh = ["1", "true", "yes"].includes((query.get("refresh") ?? "").toLowerCase());
      if (refresh) {
        const provider = query.get("provider")?.trim() || undefined;
        const free = ["1", "true", "yes"].includes((query.get("free") ?? "").toLowerCase());
        let result;
        try {
          result = await discoverModelOptions(config, env, { provider, freeOnly: free });
        } catch (error) {
          throw new HttpError(400, errorPayload(error));
        }
        sendJson(res, 200, {
          models: result.models,
          warnings: result.warnings,
          refreshed: true,
          provider: provider ?? null,
          freeOnly: free,
        });
        return;
      }
      sendJson(res, 200, { models: listModelOptions(config, env) });
      return;
    }

    if (pathname === "/api/tools" && method === "GET") {
      const tooling = createNodeTooling(serverCwd);
      const mcp = await connectMcpServers(config.mcp, { env, cwd: serverCwd });
      try {
        for (const tool of mcp.tools) tooling.tools.register(tool);
        sendJson(res, 200, {
          tools: [
            ...tooling.tools.definitions(),
            SUBAGENT_TOOL_DEFINITION,
          ].map((definition) => ({
            name: definition.name,
            description: definition.description,
            parameters: definition.parameters,
          })),
        });
      } finally {
        await mcp.close();
      }
      return;
    }

    if (pathname === "/api/sessions" && method === "GET") {
      const queryText = query.get("q")?.trim() ?? "";
      const sessions = queryText ? await store.search(queryText) : await store.list();
      const cwdFilter = query.get("cwd");
      sendJson(res, 200, {
        sessions: cwdFilter ? sessions.filter((session) => session.cwd === path.resolve(cwdFilter)) : sessions,
      });
      return;
    }

    if (pathname === "/api/sessions" && method === "POST") {
      const body = await readJsonBody(req);
      let sessionCwd = serverCwd;
      if (body.cwd !== undefined) {
        if (typeof body.cwd !== "string") throw new HttpError(400, 'Field "cwd" must be a string');
        sessionCwd = path.resolve(serverCwd, body.cwd);
        const stat = await fs.stat(sessionCwd).catch(() => null);
        if (!stat || !stat.isDirectory()) {
          throw new HttpError(400, `Field "cwd" is not a directory: ${body.cwd}`);
        }
      }
      if (body.title !== undefined && typeof body.title !== "string") {
        throw new HttpError(400, 'Field "title" must be a string');
      }
      if (body.model !== undefined && typeof body.model !== "string") {
        throw new HttpError(400, 'Field "model" must be a string');
      }
      const session = await store.create({
        cwd: sessionCwd,
        title: typeof body.title === "string" ? body.title : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
      });
      sendJson(res, 201, { session });
      return;
    }

    const promptMatch = /^\/api\/sessions\/([^/]+)\/prompt$/.exec(pathname);
    if (promptMatch && method === "POST") {
      await handlePrompt(req, res, decodeURIComponent(promptMatch[1]!), query);
      return;
    }

    const compactMatch = /^\/api\/sessions\/([^/]+)\/compact$/.exec(pathname);
    if (compactMatch && method === "POST") {
      await handleCompact(req, res, decodeURIComponent(compactMatch[1]!));
      return;
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      if (method === "GET") {
        const session = await store.load(sessionId);
        if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
        sendJson(res, 200, { session });
        return;
      }
      if (method === "DELETE") {
        const deleted = await store.delete(sessionId);
        if (!deleted) throw new HttpError(404, `Session not found: ${sessionId}`);
        sendJson(res, 200, { deleted: true });
        return;
      }
      throw new HttpError(405, "Method not allowed");
    }

    throw new HttpError(404, "Not found");
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendText(res, 400, "Bad request\n");
      return;
    }
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, { ...corsHeaders });
      res.end();
      return;
    }

    try {
      if (pathname === "/health" || pathname.startsWith("/api/")) {
        await handleApi(req, res, pathname, url.searchParams);
        return;
      }
      if (method === "GET" || method === "HEAD") {
        await serveStatic(req, res, pathname);
        return;
      }
      sendText(res, 404, "Not found\n");
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = errorPayload(error);
      if (!res.headersSent) {
        sendJson(res, status, { error: message });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
