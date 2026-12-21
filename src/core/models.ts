import type { ProviderType } from "./types.ts";

export interface ProviderPreset {
  id: string;
  label: string;
  type: ProviderType;
  baseURL?: string;
  apiKeyEnv?: string;
  apiKeyOptional?: boolean;
  defaultModel?: string;
  models: string[];
  note?: string;
}

/**
 * Built-in provider presets. Model lists are suggestions; any model ID accepted
 * by the upstream API can be used as "provider/model".
 */
export const PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    type: "anthropic",
    baseURL: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModel: "claude-sonnet-4-5-20250929",
    models: ["claude-sonnet-4-5-20250929", "claude-opus-4-1", "claude-3-5-haiku-20241022"],
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "gpt-5", "gpt-5-mini", "o4-mini"],
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    type: "openai",
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "anthropic/claude-sonnet-4.5",
    models: ["anthropic/claude-sonnet-4.5", "openai/gpt-4.1", "google/gemini-2.5-pro"],
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    type: "openai",
    baseURL: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  groq: {
    id: "groq",
    label: "Groq",
    type: "openai",
    baseURL: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    defaultModel: "llama-3.3-70b-versatile",
    models: ["llama-3.3-70b-versatile", "qwen-2.5-coder-32b"],
  },
  mistral: {
    id: "mistral",
    label: "Mistral",
    type: "openai",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    defaultModel: "mistral-large-latest",
    models: ["mistral-large-latest", "codestral-latest"],
  },
  xai: {
    id: "xai",
    label: "xAI",
    type: "openai",
    baseURL: "https://api.x.ai/v1",
    apiKeyEnv: "XAI_API_KEY",
    defaultModel: "grok-4",
    models: ["grok-4", "grok-3-mini"],
  },
  ollama: {
    id: "ollama",
    label: "Ollama (local)",
    type: "openai",
    baseURL: "http://127.0.0.1:11434/v1",
    apiKeyEnv: "OLLAMA_API_KEY",
    apiKeyOptional: true,
    defaultModel: "llama3.2",
    models: ["llama3.2", "qwen2.5-coder:32b", "deepseek-r1:14b"],
    note: "Requires a running Ollama server. Override OLLAMA_HOST or provider.ollama.baseURL.",
  },
  mock: {
    id: "mock",
    label: "Mock (offline demo)",
    type: "mock",
    defaultModel: "echo",
    models: ["echo"],
    note: "Deterministic offline provider that echoes prompts. Useful for demos and tests.",
  },
};

export function getPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS[id.toLowerCase()];
}

export interface ModelRef {
  provider: string;
  model: string;
}

export function parseModelRef(ref: string): ModelRef {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(
      `Model must be specified as "provider/model" (for example "anthropic/claude-sonnet-4-5-20250929"); got "${ref}".`,
    );
  }
  return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
}
