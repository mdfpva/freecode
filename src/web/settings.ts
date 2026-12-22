import type { FreeCodeConfig } from "../core/config.ts";
import { PROVIDER_PRESETS } from "../core/models.ts";
import { parseKeyLines } from "../core/accounts.ts";
import { safeStorage } from "./storage.ts";

export interface WebSettings {
  mode: "local" | "remote";
  providerId: string;
  providerType: "openai" | "anthropic" | "mock";
  modelId: string;
  smallModel: string;
  baseURL: string;
  apiKey: string;
  /** Extra keys for the same provider, one per line; rotated automatically on quota/rate-limit errors. */
  extraApiKeys: string;
  serverUrl: string;
  token: string;
  remoteCwd: string;
  remoteModel: string;
  autoApprove: boolean;
  planMode: boolean;
}

export const DEFAULT_SETTINGS: WebSettings = {
  mode: "local",
  providerId: "mock",
  providerType: "mock",
  modelId: "echo",
  smallModel: "",
  baseURL: "",
  apiKey: "",
  extraApiKeys: "",
  serverUrl: "",
  token: "",
  remoteCwd: "",
  remoteModel: "",
  autoApprove: false,
  planMode: false,
};

export interface WebProviderChoice {
  id: string;
  label: string;
  type: "openai" | "anthropic" | "mock";
  baseURL: string;
  apiKeyEnv?: string;
  defaultModel: string;
  models: string[];
  note: string;
  needsBaseURL: boolean;
}

const OPENROUTER_NOTE =
  "OpenRouter routes to hundreds of models from one API. Create a key at https://openrouter.ai/keys, then use Fetch models below (the public catalog works even before you paste a key) and tick Free only to find :free models. Requests go directly from this browser to OpenRouter, which supports CORS.";

const CHOICE_ORDER = [
  "openrouter",
  "anthropic",
  "openai",
  "deepseek",
  "groq",
  "mistral",
  "xai",
  "ollama",
  "mock",
];

export const WEB_PROVIDER_CHOICES: WebProviderChoice[] = [
  ...CHOICE_ORDER.map((id) => PROVIDER_PRESETS[id]!).map((preset) => ({
    id: preset.id,
    label: preset.label,
    type: preset.type,
    baseURL: preset.baseURL ?? "",
    apiKeyEnv: preset.apiKeyEnv,
    defaultModel: preset.defaultModel ?? "",
    models: preset.models,
    note:
      preset.id === "openrouter"
        ? OPENROUTER_NOTE
        : preset.note ??
          (preset.type === "mock"
            ? "Echoes prompts offline; no API key required. Great for trying the app."
            : `Requests go directly from this browser to ${preset.label}. The key is stored only in this browser.`),
    needsBaseURL: false,
  })),
  {
    id: "custom-openai",
    label: "Custom OpenAI-compatible",
    type: "openai",
    baseURL: "",
    defaultModel: "",
    models: [],
    note: "Any OpenAI-compatible /chat/completions endpoint (vLLM, LM Studio, llama.cpp, gateway).",
    needsBaseURL: true,
  },
  {
    id: "custom-anthropic",
    label: "Custom Anthropic-compatible",
    type: "anthropic",
    baseURL: "",
    defaultModel: "",
    models: [],
    note: "Any Anthropic-compatible endpoint: enter the origin without /v1 (FreeCode calls <baseURL>/v1/messages).",
    needsBaseURL: true,
  },
];

export function getProviderChoice(id: string): WebProviderChoice {
  return (
    WEB_PROVIDER_CHOICES.find((choice) => choice.id === id) ??
    WEB_PROVIDER_CHOICES.find((choice) => choice.id === "mock") ??
    WEB_PROVIDER_CHOICES[0]!
  );
}

const SETTINGS_KEY = "freecode.settings.v1";

export function loadSettings(): WebSettings {
  const raw = safeStorage.get(SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<WebSettings>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_SETTINGS };
    }
    const merged: WebSettings = { ...DEFAULT_SETTINGS };
    if (parsed.mode === "local" || parsed.mode === "remote") merged.mode = parsed.mode;
    if (typeof parsed.providerId === "string" && parsed.providerId.trim()) {
      merged.providerId = parsed.providerId;
    }
    if (
      parsed.providerType === "openai" ||
      parsed.providerType === "anthropic" ||
      parsed.providerType === "mock"
    ) {
      merged.providerType = parsed.providerType;
    }
    for (const key of [
      "modelId",
      "smallModel",
      "baseURL",
      "apiKey",
      "extraApiKeys",
      "serverUrl",
      "token",
      "remoteCwd",
      "remoteModel",
    ] as const) {
      if (typeof parsed[key] === "string") merged[key] = parsed[key] as string;
    }
    if (typeof parsed.autoApprove === "boolean") merged.autoApprove = parsed.autoApprove;
    if (typeof parsed.planMode === "boolean") merged.planMode = parsed.planMode;
    const choice = getProviderChoice(merged.providerId);
    merged.providerId = choice.id;
    merged.providerType = choice.type;
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: WebSettings): void {
  safeStorage.set(SETTINGS_KEY, JSON.stringify(settings));
}

export function localModelRef(settings: WebSettings): string {
  return `${settings.providerId}/${settings.modelId.trim()}`;
}

export function buildLocalConfig(settings: WebSettings): FreeCodeConfig {
  const providerId = settings.providerId;
  const providerEntry: Record<string, unknown> = { type: settings.providerType };
  if (settings.baseURL.trim()) providerEntry.baseURL = settings.baseURL.trim();
  if (settings.apiKey.trim()) providerEntry.apiKey = settings.apiKey.trim();
  const primaryKey = settings.apiKey.trim();
  const extraKeys = parseKeyLines(settings.extraApiKeys ?? "").filter((key) => key !== primaryKey);
  if (extraKeys.length > 0) {
    providerEntry.accounts = extraKeys.map((apiKey) => ({ apiKey }));
  }
  const config: FreeCodeConfig = {
    model: localModelRef(settings),
    provider: { [providerId]: providerEntry },
  };
  const smallModel = settings.smallModel.trim();
  if (smallModel) config.smallModel = `${providerId}/${smallModel}`;
  return config;
}

export function validateLocalSettings(settings: WebSettings): void {
  const choice = getProviderChoice(settings.providerId);
  if (!settings.modelId.trim()) {
    throw new Error("Model ID is empty. Open Settings and set a model ID.");
  }
  if (choice.type === "mock") return;
  const baseURL = settings.baseURL.trim() || choice.baseURL;
  if (!baseURL) {
    throw new Error(`Base URL is required for ${choice.label}. Open Settings to set it.`);
  }
  const needsKey =
    choice.apiKeyEnv !== undefined &&
    !choice.id.startsWith("custom-") &&
    choice.id !== "ollama";
  if (needsKey && !settings.apiKey.trim()) {
    throw new Error(
      `An API key is required for ${choice.label}. Open Settings to add it (it is stored only in this browser).`,
    );
  }
}
