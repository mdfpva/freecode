import { createAbortError, throwIfAborted } from "./abort.ts";

export const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export const OPENROUTER_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

const DEFAULT_EXCHANGE_TIMEOUT_MS = 15_000;

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** Base64url-encode raw bytes without padding (browser + Node compatible). */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function webCrypto(): Crypto {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi) {
    throw new Error("Web Crypto API is unavailable; use a manual API key instead of browser sign-in.");
  }
  return cryptoApi;
}

/** Generate a random PKCE code verifier (32 random bytes, base64url = 43 chars). */
export function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32);
  webCrypto().getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/** Derive the S256 code challenge for a verifier: base64url(SHA-256(verifier)). */
export async function codeChallengeForVerifier(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await webCrypto().subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

export async function generatePkce(): Promise<PkcePair> {
  const verifier = generateCodeVerifier();
  const challenge = await codeChallengeForVerifier(verifier);
  return { verifier, challenge };
}

export interface OpenRouterAuthUrlOptions {
  /** Omit for headless/manual flows where OpenRouter displays a code to copy. */
  callbackUrl?: string;
  codeChallenge: string;
  /** Prefill the created API key's label in OpenRouter. */
  keyLabel?: string;
  /** Credit limit in US dollars to prefill (OpenRouter allows up to two decimal places). */
  limit?: number;
  /** Optional expiry prefill, e.g. "1-day", "7-days", "30-days", or "never". */
  expiration?: string;
  /** Returned unchanged on the callback URL for CSRF protection. */
  state?: string;
  /** Override the authorization endpoint (self-hosted proxy or tests). */
  authUrl?: string;
}

export function buildOpenRouterAuthUrl(options: OpenRouterAuthUrlOptions): string {
  const base = (options.authUrl ?? OPENROUTER_AUTH_URL).trim();
  const params = new URLSearchParams();
  if (options.callbackUrl?.trim()) params.set("callback_url", options.callbackUrl.trim());
  params.set("code_challenge", options.codeChallenge);
  params.set("code_challenge_method", "S256");
  if (options.keyLabel?.trim()) params.set("key_label", options.keyLabel.trim());
  if (options.limit !== undefined && Number.isFinite(options.limit)) {
    params.set("limit", String(options.limit));
  }
  if (options.expiration?.trim()) params.set("expiration", options.expiration.trim());
  if (options.state?.trim()) params.set("state", options.state.trim());
  const joiner = base.includes("?") ? "&" : "?";
  return `${base}${joiner}${params.toString()}`;
}

/**
 * Accept a raw authorization code or a full redirect URL pasted by the user.
 * Throws a clear error if the URL indicates denial or has no code parameter.
 */
export function extractOAuthCode(input: string): string {
  const trimmed = input.trim().replace(/^["']|["']$/g, "").trim();
  if (!trimmed) throw new Error("No authorization code provided.");
  if (trimmed.includes("code=") || /^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
    let url: URL;
    try {
      url = new URL(trimmed, "http://localhost/");
    } catch {
      url = null as unknown as URL;
    }
    if (url) {
      const error = url.searchParams.get("error");
      if (error) {
        const description = url.searchParams.get("error_description");
        throw new Error(
          `OpenRouter authorization failed: ${error}${description ? ` (${description})` : ""}`,
        );
      }
      const code = url.searchParams.get("code")?.trim();
      if (code) return code;
      if (/^https?:\/\//i.test(trimmed) || trimmed.includes("?")) {
        throw new Error('The URL does not contain a "code" parameter.');
      }
    }
  }
  return trimmed;
}

export interface ExchangeOpenRouterCodeOptions {
  code: string;
  codeVerifier: string;
  /** Override the key exchange endpoint (self-hosted proxy or tests). */
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function readExchangeError(response: Response): Promise<string> {
  let text = "";
  try {
    text = (await response.text()).trim();
  } catch {
    return "";
  }
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // fall through to raw text
  }
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

/** Exchange an OpenRouter PKCE authorization code for a user-owned API key. */
export async function exchangeOpenRouterCode(options: ExchangeOpenRouterCodeOptions): Promise<string> {
  throwIfAborted(options.signal);
  const code = options.code.trim();
  if (!code) throw new Error("Authorization code is empty.");
  if (!options.codeVerifier) throw new Error("PKCE code verifier is missing.");
  const endpoint = (options.endpoint ?? OPENROUTER_KEY_EXCHANGE_URL).trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          code,
          code_verifier: options.codeVerifier,
          code_challenge_method: "S256",
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw createAbortError();
      if (controller.signal.aborted) {
        throw new Error(`OpenRouter key exchange timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw new Error(
        `OpenRouter key exchange failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      const detail = await readExchangeError(response);
      throw new Error(
        `OpenRouter key exchange failed (${response.status})${detail ? `: ${detail}` : ""}`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (options.signal?.aborted) throw createAbortError();
      if (controller.signal.aborted) {
        throw new Error(`OpenRouter key exchange timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw new Error("OpenRouter key exchange returned an invalid JSON response.");
    }
    const key =
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as { key?: unknown }).key
        : undefined;
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new Error("OpenRouter key exchange response did not contain an API key.");
    }
    return key.trim();
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
