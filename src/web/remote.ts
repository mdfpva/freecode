import type { AgentEvent, Session, SessionSummary } from "../core/types.ts";
import { parseSSE } from "../core/sse.ts";

export interface RemoteModel {
  ref: string;
  provider: string;
  model: string;
  label?: string;
  available?: boolean;
  isDefault?: boolean;
  source?: string;
  apiKeyEnv?: string;
  name?: string;
  contextLength?: number;
  promptPricePerMillion?: number;
  completionPricePerMillion?: number;
  free?: boolean;
}

export interface RemoteInfo {
  name: string;
  version: string;
  cwd: string;
  defaultModel: string | null;
  models: RemoteModel[];
}

export interface RemoteModelRefreshResult {
  models: RemoteModel[];
  warnings: string[];
  refreshed: boolean;
  provider?: string | null;
  freeOnly?: boolean;
}

function normalizeBase(serverUrl: string): string {
  const trimmed = serverUrl.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Server URL is empty.");
  return trimmed;
}

function buildHeaders(token: string, json: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers["content-type"] = "application/json";
  if (token.trim()) headers.authorization = `Bearer ${token.trim()}`;
  return headers;
}

async function responseError(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string };
    if (data.error) return data.error;
  } catch {
    // fall through
  }
  return `HTTP ${response.status} ${response.statusText}`;
}

export async function fetchRemoteInfo(
  serverUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<RemoteInfo> {
  const base = normalizeBase(serverUrl);
  let response: Response;
  try {
    response = await fetch(`${base}/api/info`, { headers: buildHeaders(token, false), signal });
  } catch (error) {
    throw new Error(
      `Could not reach ${base}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) throw new Error(await responseError(response));
  return (await response.json()) as RemoteInfo;
}

/** Ask the server to fetch live model catalogs for its configured providers. */
export async function refreshRemoteModels(
  serverUrl: string,
  token: string,
  options: { provider?: string; free?: boolean; signal?: AbortSignal } = {},
): Promise<RemoteModelRefreshResult> {
  const base = normalizeBase(serverUrl);
  const params = new URLSearchParams({ refresh: "1" });
  if (options.provider?.trim()) params.set("provider", options.provider.trim());
  if (options.free) params.set("free", "1");
  const response = await fetch(`${base}/api/models?${params.toString()}`, {
    headers: buildHeaders(token, false),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  return (await response.json()) as RemoteModelRefreshResult;
}

export async function listRemoteSessions(
  serverUrl: string,
  token: string,
  options: { signal?: AbortSignal; query?: string } = {},
): Promise<SessionSummary[]> {
  const base = normalizeBase(serverUrl);
  const query = options.query?.trim();
  const suffix = query ? `?q=${encodeURIComponent(query)}` : "";
  const response = await fetch(`${base}/api/sessions${suffix}`, {
    headers: buildHeaders(token, false),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  const data = (await response.json()) as { sessions: SessionSummary[] };
  return data.sessions ?? [];
}

export async function createRemoteSession(
  serverUrl: string,
  token: string,
  input: { cwd?: string; model?: string; title?: string } = {},
): Promise<Session> {
  const base = normalizeBase(serverUrl);
  const body: Record<string, unknown> = {};
  if (input.cwd) body.cwd = input.cwd;
  if (input.model) body.model = input.model;
  if (input.title) body.title = input.title;
  const response = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: buildHeaders(token, true),
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await responseError(response));
  const data = (await response.json()) as { session: Session };
  return data.session;
}

export async function fetchRemoteSession(
  serverUrl: string,
  token: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<Session> {
  const base = normalizeBase(serverUrl);
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, {
    headers: buildHeaders(token, false),
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  const data = (await response.json()) as { session: Session };
  return data.session;
}

export async function deleteRemoteSession(
  serverUrl: string,
  token: string,
  sessionId: string,
): Promise<void> {
  const base = normalizeBase(serverUrl);
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: buildHeaders(token, false),
  });
  if (!response.ok) throw new Error(await responseError(response));
}

export interface RemoteCompactResult {
  session: Session;
  compacted: boolean;
  removedMessages: number;
  keptMessages: number;
}

export async function compactRemoteSession(
  serverUrl: string,
  token: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<RemoteCompactResult> {
  const base = normalizeBase(serverUrl);
  const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
    method: "POST",
    headers: buildHeaders(token, true),
    body: "{}",
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  return (await response.json()) as RemoteCompactResult;
}

export interface RemotePromptOptions {
  serverUrl: string;
  token: string;
  sessionId: string;
  prompt: string;
  model?: string;
  auto?: boolean;
  plan?: boolean;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

export interface RemotePromptResult {
  session?: Session;
  finalText?: string;
  stoppedReason?: string;
}

export async function promptRemote(options: RemotePromptOptions): Promise<RemotePromptResult> {
  const base = normalizeBase(options.serverUrl);
  const body: Record<string, unknown> = {
    prompt: options.prompt,
    auto: Boolean(options.auto),
    plan: Boolean(options.plan),
    stream: true,
  };
  if (options.model) body.model = options.model;
  let response: Response;
  try {
    response = await fetch(
      `${base}/api/sessions/${encodeURIComponent(options.sessionId)}/prompt`,
      {
        method: "POST",
        headers: buildHeaders(options.token, true),
        body: JSON.stringify(body),
        signal: options.signal,
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new Error(
      `Could not reach ${base}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) throw new Error(await responseError(response));

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = (await response.json()) as {
      session: Session;
      finalText: string;
      stoppedReason: string;
    };
    return data;
  }

  let done: RemotePromptResult = {};
  let lastError: string | undefined;
  for await (const sse of parseSSE(response, options.signal)) {
    if (!sse.data) continue;
    let event: AgentEvent;
    try {
      event = JSON.parse(sse.data) as AgentEvent;
    } catch {
      continue;
    }
    options.onEvent(event);
    if (event.type === "error") lastError = event.message;
    if (event.type === "done") {
      done = {
        session: event.session,
        finalText: event.finalText,
        stoppedReason: event.stoppedReason,
      };
    }
  }
  if (!done.session) {
    throw new Error(lastError ?? "Server closed the stream before the response completed.");
  }
  return done;
}
