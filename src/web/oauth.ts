import {
  buildOpenRouterAuthUrl,
  exchangeOpenRouterCode,
  generatePkce,
} from "../core/oauth.ts";
import { base64UrlEncode } from "../core/oauth.ts";
import type { WebSettings } from "./settings.ts";
import { getProviderChoice } from "./settings.ts";
import { safeStorage } from "./storage.ts";

export const WEB_OAUTH_PENDING_KEY = "freecode.oauth.v1";
const PENDING_MAX_AGE_MS = 15 * 60_000;

export interface WebOAuthDraft {
  mode: "local" | "remote";
  modelId: string;
  smallModel: string;
  baseURL: string;
  extraApiKeys: string;
}

export interface PendingWebOAuth {
  verifier: string;
  state: string;
  createdAt: number;
  draft: WebOAuthDraft;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function parseDraft(value: unknown): WebOAuthDraft | null {
  if (!isRecord(value)) return null;
  const mode = value.mode === "remote" ? "remote" : value.mode === "local" ? "local" : null;
  if (!mode) return null;
  const fields = ["modelId", "smallModel", "baseURL", "extraApiKeys"] as const;
  const draft: WebOAuthDraft = {
    mode,
    modelId: "",
    smallModel: "",
    baseURL: "",
    extraApiKeys: "",
  };
  for (const field of fields) {
    const raw = value[field];
    if (raw !== undefined && typeof raw !== "string") return null;
    draft[field] = (raw as string | undefined) ?? "";
  }
  return draft;
}

/** Read the pending browser sign-in without clearing it. */
export function readPendingWebLogin(now = Date.now()): PendingWebOAuth | null {
  const raw = safeStorage.get(WEB_OAUTH_PENDING_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const verifier = parsed.verifier;
    const state = parsed.state;
    const createdAt = parsed.createdAt;
    const draft = parseDraft(parsed.draft);
    if (typeof verifier !== "string" || !verifier) return null;
    if (typeof state !== "string" || !state) return null;
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
    if (!draft) return null;
    if (now - createdAt > PENDING_MAX_AGE_MS) {
      safeStorage.remove(WEB_OAUTH_PENDING_KEY);
      return null;
    }
    return { verifier, state, createdAt, draft };
  } catch {
    return null;
  }
}

/** Read and clear the pending browser sign-in. */
export function takePendingWebLogin(now = Date.now()): PendingWebOAuth | null {
  const pending = readPendingWebLogin(now);
  safeStorage.remove(WEB_OAUTH_PENDING_KEY);
  return pending;
}

export function clearPendingWebLogin(): void {
  safeStorage.remove(WEB_OAUTH_PENDING_KEY);
}

export interface StartWebLoginOptions {
  draft: WebOAuthDraft;
  /** Exact URL OpenRouter should redirect back to (no query/hash). */
  callbackUrl: string;
  authUrl?: string;
  keyLabel?: string;
  now?: () => number;
  /** Test hook for deterministic state values. */
  state?: string;
}

/** Begin OpenRouter PKCE sign-in in the browser and persist verifier/state/draft for the redirect back. */
export async function startOpenRouterWebLogin(
  options: StartWebLoginOptions,
): Promise<{ authUrl: string; state: string }> {
  if (!options.callbackUrl.trim()) throw new Error("Missing OAuth callback URL.");
  const { verifier, challenge } = await generatePkce();
  const state = options.state?.trim() || randomState();
  const now = options.now?.() ?? Date.now();
  const pending: PendingWebOAuth = {
    verifier,
    state,
    createdAt: now,
    draft: options.draft,
  };
  safeStorage.set(WEB_OAUTH_PENDING_KEY, JSON.stringify(pending));
  const authUrl = buildOpenRouterAuthUrl({
    callbackUrl: options.callbackUrl,
    codeChallenge: challenge,
    state,
    keyLabel: options.keyLabel ?? "FreeCode web",
    authUrl: options.authUrl,
  });
  return { authUrl, state };
}

export interface HandleWebCallbackOptions {
  exchangeUrl?: string;
  signal?: AbortSignal;
  now?: () => number;
}

export interface WebLoginResult {
  key: string;
  draft: WebOAuthDraft;
}

/**
 * Complete the redirect back from OpenRouter: verify state, exchange the code for a key,
 * and return the saved form draft. Returns null when the query has no OAuth parameters.
 */
export async function handleOpenRouterCallback(
  search: string,
  options: HandleWebCallbackOptions = {},
): Promise<WebLoginResult | null> {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  const error = params.get("error");
  const errorDescription = params.get("error_description");
  const state = params.get("state");
  if (!code && !error) return null;

  const pending = takePendingWebLogin(options.now?.());
  if (!pending) {
    if (error) {
      throw new Error(
        `OpenRouter sign-in failed: ${error}${errorDescription ? ` (${errorDescription})` : ""}`,
      );
    }
    throw new Error(
      "OpenRouter sign-in expired or was started in another browser. Try again from Settings.",
    );
  }
  if (error) {
    throw new Error(
      `OpenRouter sign-in failed: ${error}${errorDescription ? ` (${errorDescription})` : ""}`,
    );
  }
  if (!state || state !== pending.state) {
    throw new Error("OpenRouter sign-in state did not match. Try again from Settings.");
  }
  if (!code) throw new Error("OpenRouter did not return an authorization code.");
  const key = await exchangeOpenRouterCode({
    code,
    codeVerifier: pending.verifier,
    endpoint: options.exchangeUrl,
    signal: options.signal,
  });
  return { key, draft: pending.draft };
}

/** Merge a completed OpenRouter sign-in (fetched key + draft fields) into local-mode settings. */
export function applyWebLoginDraft(
  settings: WebSettings,
  key: string,
  draft: WebOAuthDraft,
): WebSettings {
  const choice = getProviderChoice("openrouter");
  return {
    ...settings,
    mode: draft.mode,
    providerId: "openrouter",
    providerType: choice.type,
    modelId: draft.modelId.trim() || choice.defaultModel,
    smallModel: draft.smallModel.trim(),
    baseURL: draft.baseURL.trim(),
    apiKey: key,
    extraApiKeys: draft.extraApiKeys,
  };
}
