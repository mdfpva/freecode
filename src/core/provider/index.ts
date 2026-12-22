import type { Provider } from "../types.ts";
import type { ResolvedProviderConfig } from "../config.ts";
import { assertProviderReady } from "../config.ts";
import { OpenAIProvider } from "./openai.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { MockProvider } from "./mock.ts";
import { KeyPoolProvider } from "./key-pool.ts";
import type { ProviderSwitchInfo } from "./key-pool.ts";

export { ProviderError } from "./errors.ts";
export { OpenAIProvider } from "./openai.ts";
export { AnthropicProvider } from "./anthropic.ts";
export { MockProvider } from "./mock.ts";
export { KeyPoolProvider, isKeyRotationError } from "./key-pool.ts";
export type { KeyPoolAccount, KeyPoolProviderOptions, ProviderSwitchInfo } from "./key-pool.ts";

export interface CreateProviderOptions {
  /** Override the rate-limit cooldown for rotated accounts (default 60s). */
  cooldownMs?: number;
  /** Clock override (tests). */
  now?: () => number;
  /** Called after transparently switching to another account on a key/quota failure. */
  onAccountSwitch?: (info: ProviderSwitchInfo) => void;
}

export function createProvider(
  resolved: ResolvedProviderConfig,
  options: CreateProviderOptions = {},
): Provider {
  if (resolved.type === "mock") return new MockProvider(resolved.id);
  assertProviderReady(resolved);
  const buildAccountProvider = (apiKey?: string): Provider => {
    if (resolved.type === "openai") {
      return new OpenAIProvider({
        id: resolved.id,
        baseURL: resolved.baseURL!,
        apiKey,
        headers: resolved.headers,
      });
    }
    if (resolved.type === "anthropic") {
      return new AnthropicProvider({
        id: resolved.id,
        baseURL: resolved.baseURL!,
        apiKey,
        headers: resolved.headers,
      });
    }
    throw new Error(`Unsupported provider type: ${String(resolved.type)}`);
  };

  if (resolved.accounts.length <= 1) {
    return buildAccountProvider(resolved.accounts[0]?.apiKey ?? resolved.apiKey);
  }
  const accounts = resolved.accounts.map((account) => ({
    label: account.label,
    apiKey: account.apiKey,
    provider: buildAccountProvider(account.apiKey),
  }));
  return new KeyPoolProvider({
    id: resolved.id,
    accounts,
    cooldownMs: options.cooldownMs,
    now: options.now,
    onAccountSwitch: options.onAccountSwitch,
  });
}

/**
 * Stable identity for a resolved provider configuration, used to share a provider instance
 * (and therefore its active-account rotation state) across runtimes within one process.
 */
export function providerConfigSignature(resolved: ResolvedProviderConfig): string {
  return JSON.stringify({
    id: resolved.id,
    type: resolved.type,
    baseURL: resolved.baseURL,
    headers: resolved.headers,
    accounts: resolved.accounts.map((account) => ({
      label: account.label,
      apiKey: account.apiKey,
      apiKeyEnv: account.apiKeyEnv,
    })),
  });
}

const MAX_CACHED_PROVIDERS = 64;

/** Get a provider from a process-level cache, creating it on first use. */
export function getCachedProvider(
  cache: Map<string, Provider>,
  resolved: ResolvedProviderConfig,
  options: CreateProviderOptions = {},
): Provider {
  const key = providerConfigSignature(resolved);
  const existing = cache.get(key);
  if (existing) return existing;
  const provider = createProvider(resolved, options);
  if (cache.size >= MAX_CACHED_PROVIDERS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, provider);
  return provider;
}
