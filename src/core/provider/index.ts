import type { Provider } from "../types.ts";
import type { ResolvedProviderConfig } from "../config.ts";
import { assertProviderReady } from "../config.ts";
import { OpenAIProvider } from "./openai.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { MockProvider } from "./mock.ts";

export { ProviderError } from "./errors.ts";
export { OpenAIProvider } from "./openai.ts";
export { AnthropicProvider } from "./anthropic.ts";
export { MockProvider } from "./mock.ts";

export function createProvider(resolved: ResolvedProviderConfig): Provider {
  if (resolved.type === "mock") return new MockProvider(resolved.id);
  assertProviderReady(resolved);
  if (resolved.type === "openai") {
    return new OpenAIProvider({
      id: resolved.id,
      baseURL: resolved.baseURL!,
      apiKey: resolved.apiKey,
      headers: resolved.headers,
    });
  }
  if (resolved.type === "anthropic") {
    return new AnthropicProvider({
      id: resolved.id,
      baseURL: resolved.baseURL!,
      apiKey: resolved.apiKey,
      headers: resolved.headers,
    });
  }
  throw new Error(`Unsupported provider type: ${String(resolved.type)}`);
}
