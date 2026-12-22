import type { ResolvedProviderConfig } from "./config.ts";
import { createAbortError, throwIfAborted } from "./abort.ts";
import { readErrorBody } from "./provider/errors.ts";

/** A model returned by a provider's live model-list endpoint. */
export interface DiscoveredModel {
  id: string;
  name?: string;
  contextLength?: number;
  /** USD per million input tokens when the provider publishes pricing (OpenRouter). */
  promptPricePerMillion?: number;
  /** USD per million output tokens when the provider publishes pricing (OpenRouter). */
  completionPricePerMillion?: number;
  /** True for OpenRouter `:free` models or models with zero published pricing. */
  free?: boolean;
}

export interface DiscoverModelsOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const ANTHROPIC_VERSION = "2023-06-01";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveNumber(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return num;
}

/** Convert a per-token USD price string/number (OpenRouter) to USD per million tokens. */
function readPricePerMillion(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num) || num < 0) return undefined;
  return num * 1_000_000;
}

function normalizeEntry(entry: unknown): DiscoveredModel | null {
  if (!isRecord(entry)) return null;
  const id = readString(entry.id);
  if (!id) return null;
  const model: DiscoveredModel = { id };
  const name = readString(entry.name) ?? readString(entry.display_name) ?? readString(entry.title);
  // OpenRouter's `name` often just repeats the id; keep it only when it adds information.
  if (name && name !== id) model.name = name;
  const contextLength =
    readPositiveNumber(entry.context_length) ??
    readPositiveNumber(entry.contextLength) ??
    readPositiveNumber(entry.max_context_length);
  if (contextLength !== undefined) model.contextLength = contextLength;
  if (isRecord(entry.pricing)) {
    const prompt = readPricePerMillion(entry.pricing.prompt);
    const completion = readPricePerMillion(entry.pricing.completion);
    if (prompt !== undefined) model.promptPricePerMillion = prompt;
    if (completion !== undefined) model.completionPricePerMillion = completion;
    if (prompt === 0 && completion === 0) model.free = true;
  }
  if (id.endsWith(":free")) model.free = true;
  return model;
}

function normalizeModelPayload(payload: unknown): DiscoveredModel[] {
  let entries: unknown[] = [];
  if (Array.isArray(payload)) entries = payload;
  else if (isRecord(payload)) {
    if (Array.isArray(payload.data)) entries = payload.data;
    else if (Array.isArray(payload.models)) entries = payload.models;
  }
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const model = normalizeEntry(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

function discoveryHeaders(resolved: ResolvedProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json", ...resolved.headers };
  if (resolved.type === "anthropic") {
    if (!headers["anthropic-version"]) headers["anthropic-version"] = ANTHROPIC_VERSION;
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    if (resolved.apiKey && !headers["x-api-key"]) headers["x-api-key"] = resolved.apiKey;
  } else if (resolved.apiKey && !headers.authorization && !headers.Authorization) {
    headers.authorization = `Bearer ${resolved.apiKey}`;
  }
  return headers;
}

function discoveryUrl(resolved: ResolvedProviderConfig): string {
  const base = (resolved.baseURL ?? "").replace(/\/+$/, "");
  if (resolved.type === "anthropic") return `${base}/v1/models?limit=1000`;
  return `${base}/models`;
}

/**
 * Fetch the live model list from a provider (OpenAI-compatible `/models` or Anthropic `/v1/models`).
 * OpenRouter's endpoint also returns names, context lengths, pricing, and `:free` markers.
 * Throws a descriptive error on HTTP, network, timeout, or parse failures; aborts with AbortError.
 */
export async function fetchProviderModels(
  resolved: ResolvedProviderConfig,
  options: DiscoverModelsOptions = {},
): Promise<DiscoveredModel[]> {
  throwIfAborted(options.signal);
  if (resolved.type === "mock") {
    return [{ id: resolved.defaultModel ?? "echo", name: "Offline mock provider", free: true }];
  }
  if (!resolved.baseURL) {
    throw new Error(`Provider "${resolved.id}" has no base URL configured.`);
  }
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let response: Response;
    try {
      response = await fetch(discoveryUrl(resolved), {
        method: "GET",
        headers: discoveryHeaders(resolved),
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw createAbortError();
      if (controller.signal.aborted) {
        throw new Error(`${resolved.id} model discovery timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw new Error(
        `${resolved.id} model discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new Error(
        `${resolved.id} API error (${response.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (options.signal?.aborted) throw createAbortError();
      if (controller.signal.aborted) {
        throw new Error(`${resolved.id} model discovery timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw new Error(
        `${resolved.id} returned an invalid model list: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return normalizeModelPayload(payload);
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Format a model's pricing/context metadata for compact CLI and UI labels. */
export function formatDiscoveredModel(model: DiscoveredModel): string {
  const parts: string[] = [];
  if (model.free) {
    parts.push("free");
  } else if (model.promptPricePerMillion !== undefined) {
    const prompt = `$${formatPrice(model.promptPricePerMillion)}`;
    const completion =
      model.completionPricePerMillion !== undefined
        ? ` / $${formatPrice(model.completionPricePerMillion)}`
        : "";
    parts.push(`${prompt}${completion} per 1M tokens`);
  }
  if (model.contextLength !== undefined) {
    parts.push(`${formatContextLength(model.contextLength)} context`);
  }
  return parts.join(" · ");
}

function formatPrice(value: number): string {
  if (value === 0) return "0";
  if (value < 0.01) return value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (value < 1) return value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export function formatContextLength(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round((tokens / 1_000_000) * 10) / 10}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}
