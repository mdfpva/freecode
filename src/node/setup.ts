import path from "node:path";
import readline from "node:readline";
import type { FreeCodeConfig } from "../core/config.ts";
import type { ProviderType } from "../core/types.ts";
import { resolveProviderConfig } from "../core/config.ts";
import { maskSecret } from "../core/accounts.ts";
import { getPreset } from "../core/models.ts";
import type { DiscoveredModel } from "../core/model-catalog.ts";
import { fetchProviderModels, formatContextLength } from "../core/model-catalog.ts";
import { getConfigDir } from "./paths.ts";
import { obtainOpenRouterKey, openUrlInBrowser } from "./auth.ts";
import { isRecord, readRawConfig, resolveConfigTarget, writeRawConfig } from "./config-file.ts";

type Env = Record<string, string | undefined>;

export interface InitOptions {
  cwd: string;
  env: Env;
  configPath?: string;
  project?: boolean;
  provider?: string;
  apiKey?: string;
  baseURL?: string;
  model?: string;
  smallModel?: string;
  auto?: boolean;
  /** Sign in with OpenRouter in the browser instead of pasting a key. */
  login?: boolean;
  /** Use manual copy/paste for browser sign-in (headless environments). */
  manual?: boolean;
  noBrowser?: boolean;
  timeoutMs?: number;
}

interface SetupProvider {
  key: string;
  providerId: string;
  label: string;
  type: ProviderType;
  presetId?: string;
  custom?: boolean;
  keyHint?: string;
  hint?: string;
}

const SETUP_PROVIDERS: SetupProvider[] = [
  {
    key: "openrouter",
    providerId: "openrouter",
    label: "OpenRouter (recommended — hundreds of models, many free)",
    type: "openai",
    presetId: "openrouter",
    hint: "The public model catalog works even before you paste a key.",
    keyHint: "https://openrouter.ai/keys",
  },
  {
    key: "anthropic",
    providerId: "anthropic",
    label: "Anthropic (Claude)",
    type: "anthropic",
    presetId: "anthropic",
    keyHint: "https://console.anthropic.com/settings/keys",
  },
  {
    key: "openai",
    providerId: "openai",
    label: "OpenAI",
    type: "openai",
    presetId: "openai",
    keyHint: "https://platform.openai.com/api-keys",
  },
  {
    key: "deepseek",
    providerId: "deepseek",
    label: "DeepSeek",
    type: "openai",
    presetId: "deepseek",
    keyHint: "https://platform.deepseek.com/api_keys",
  },
  {
    key: "groq",
    providerId: "groq",
    label: "Groq",
    type: "openai",
    presetId: "groq",
    keyHint: "https://console.groq.com/keys",
  },
  {
    key: "mistral",
    providerId: "mistral",
    label: "Mistral",
    type: "openai",
    presetId: "mistral",
    keyHint: "https://console.mistral.ai/api-keys",
  },
  {
    key: "xai",
    providerId: "xai",
    label: "xAI (Grok)",
    type: "openai",
    presetId: "xai",
    keyHint: "https://console.x.ai",
  },
  {
    key: "ollama",
    providerId: "ollama",
    label: "Ollama (local models, no API key)",
    type: "openai",
    presetId: "ollama",
    hint: "Start Ollama locally first (https://ollama.com). Default endpoint: http://127.0.0.1:11434/v1.",
  },
  {
    key: "custom-openai",
    providerId: "custom",
    label: "Custom OpenAI-compatible endpoint (LM Studio, vLLM, llama.cpp, gateway)",
    type: "openai",
    custom: true,
  },
  {
    key: "custom-anthropic",
    providerId: "custom",
    label: "Custom Anthropic-compatible endpoint",
    type: "anthropic",
    custom: true,
  },
  {
    key: "mock",
    providerId: "mock",
    label: "Offline demo model (mock/echo — no API key needed)",
    type: "mock",
    presetId: "mock",
  },
];

function findSetupProvider(input: string): SetupProvider | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;
  const direct = SETUP_PROVIDERS.find(
    (provider) => provider.key === normalized || provider.providerId === normalized,
  );
  if (direct) return direct;
  if (normalized.startsWith("custom-")) {
    return SETUP_PROVIDERS.find((provider) => provider.key === normalized);
  }
  return undefined;
}

function normalizeModelInput(providerId: string, input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(`${providerId}/`)) return trimmed;
  return `${providerId}/${trimmed}`;
}

function defaultModelForProvider(provider: SetupProvider): string {
  if (provider.presetId) {
    const preset = getPreset(provider.presetId);
    if (preset?.defaultModel) return preset.defaultModel;
  }
  return "";
}

function providerKeyEnv(provider: SetupProvider): string | undefined {
  if (!provider.presetId) return undefined;
  return getPreset(provider.presetId)?.apiKeyEnv;
}

function providerKeyOptional(provider: SetupProvider): boolean {
  if (provider.type === "mock") return true;
  if (!provider.presetId) return true;
  return Boolean(getPreset(provider.presetId)?.apiKeyOptional);
}

function formatDiscoveredChoice(model: DiscoveredModel): string {
  const tags: string[] = [];
  if (model.free) tags.push("free");
  if (model.contextLength !== undefined) tags.push(`${formatContextLength(model.contextLength)} ctx`);
  if (model.name) tags.push(model.name);
  return tags.length > 0 ? `${model.id} (${tags.join(" · ")})` : model.id;
}

function filterDiscovered(models: DiscoveredModel[], query: string): DiscoveredModel[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return models;
  return models.filter((model) => {
    if (terms.includes("free") && !model.free) return false;
    const haystack = `${model.id} ${model.name ?? ""}`.toLowerCase();
    return terms.every((term) => term === "free" || haystack.includes(term));
  });
}

/**
 * Guided configuration wizard used by `freecode init`. Writes (or updates) a JSON config file
 * with a provider, model, optional small model, and optional auto-approve preference.
 * Flags skip the corresponding questions so it also works non-interactively.
 */
export async function runInit(options: InitOptions): Promise<number> {
  const input = process.stdin;
  const output = process.stdout;
  const env = options.env;

  const chosen = options.provider ? findSetupProvider(options.provider) : undefined;
  if (options.provider && !chosen) {
    const valid = SETUP_PROVIDERS.map((provider) => provider.key).join(", ");
    throw new Error(`Unknown setup provider "${options.provider}". Choose one of: ${valid}.`);
  }
  const batch = Boolean(options.provider && (options.model !== undefined || chosen?.type === "mock"));

  const rl = readline.createInterface({
    input,
    output,
    terminal: Boolean(input.isTTY),
  });
  const lines = rl[Symbol.asyncIterator]();

  async function ask(question: string, fallback = ""): Promise<string> {
    output.write(`${question}${fallback ? ` [${fallback}]` : ""} `);
    const result = await lines.next();
    if (result.done) {
      throw new Error("Setup cancelled (no input). Pass flags such as --provider, --api-key, --model, or run interactively.");
    }
    const value = result.value.trim();
    return value || fallback;
  }

  try {
    output.write(`FreeCode setup\n`);
    let targetPath = resolveConfigTarget({
      cwd: options.cwd,
      env,
      configPath: options.configPath,
      project: options.project,
    });
    if (!options.configPath && !options.project && !batch) {
      const location = await ask(
        `Save config to global (${path.join(getConfigDir(env), "config.json")}) or project (./freecode.json)? [global/project]`,
        "global",
      );
      if (/^p/i.test(location)) {
        targetPath = path.join(path.resolve(options.cwd), "freecode.json");
      } else if (location !== "global" && location !== "g" && /^[\\/]|\.json$/.test(location)) {
        targetPath = path.resolve(options.cwd, location);
      }
    }

    let provider = chosen;
    if (!provider) {
      output.write(`\nSelect a provider:\n`);
      for (let i = 0; i < SETUP_PROVIDERS.length; i++) {
        const item = SETUP_PROVIDERS[i]!;
        output.write(`  ${String(i + 1).padStart(2)}. ${item.label}\n`);
      }
      const answer = await ask(`Provider number or id`, "1");
      provider = /^[0-9]+$/.test(answer)
        ? SETUP_PROVIDERS[Number(answer) - 1]
        : findSetupProvider(answer);
      if (!provider) {
        throw new Error(`Unknown provider selection: ${answer}`);
      }
    }
    if (provider.hint) output.write(`\n${provider.hint}\n`);
    if (provider.keyHint) output.write(`API key page: ${provider.keyHint}\n`);

    const providerId = provider.providerId;
    const preset = provider.presetId ? getPreset(provider.presetId) : undefined;
    const keyEnv = providerKeyEnv(provider);
    const keyOptional = providerKeyOptional(provider);

    let baseURL = options.baseURL?.trim() || "";
    if (provider.custom) {
      if (batch && !baseURL) {
        throw new Error(`Provider ${provider.key} requires --base-url.`);
      }
      if (!baseURL) {
        baseURL = await ask(`Base URL (for example http://localhost:1234/v1)`);
        while (!baseURL.trim()) {
          baseURL = await ask(`Base URL is required. Enter the endpoint base URL`);
        }
      }
      baseURL = baseURL.trim();
    } else if (baseURL) {
      baseURL = baseURL.trim();
    }

    let apiKey = options.apiKey?.trim() || "";
    if (!apiKey && provider.type !== "mock") {
      if (provider.key === "openrouter") {
        let tryLogin = Boolean(options.login);
        if (!tryLogin && !batch) {
          const answer = await ask(
            `Sign in with OpenRouter in your browser to create a FreeCode API key? [Y/n]`,
            "y",
          );
          tryLogin = !/^n(o)?$/i.test(answer);
        }
        if (tryLogin) {
          output.write(`\nStarting OpenRouter sign-in...\n`);
          try {
            const obtained = await obtainOpenRouterKey({
              env,
              manual: options.manual,
              noBrowser: options.noBrowser,
              keyLabel: "FreeCode",
              log: (message) => output.write(`${message}\n`),
              promptForCode: async (authUrl) => {
                output.write(
                  `\nOpen this URL in your browser to sign in to OpenRouter:\n\n${authUrl}\n\n`,
                );
                return await ask(`Paste the authorization code (or the full redirect URL):`);
              },
            });
            apiKey = obtained.key;
            output.write(`Signed in to OpenRouter (key ${maskSecret(apiKey)}).\n`);
          } catch (error) {
            output.write(
              `OpenRouter sign-in failed: ${error instanceof Error ? error.message : String(error)}\n`,
            );
            if (batch) throw error;
            output.write(`Falling back to manual API key entry.\n`);
          }
        }
      }
      if (!apiKey && !batch && provider.keyHint && !(keyEnv && env[keyEnv])) {
        const answer = await ask(
          `Open the ${provider.label} API key page in your browser now? [Y/n]`,
          "y",
        );
        if (!/^n(o)?$/i.test(answer)) {
          output.write(`Opening API key page: ${provider.keyHint}\n`);
          const opened = await openUrlInBrowser(provider.keyHint);
          if (!opened) {
            output.write(`Could not open a browser automatically. Visit ${provider.keyHint}\n`);
          }
          output.write("After signing in, create or copy an API key and paste it below.\n");
        }
      }
      if (!apiKey) {
        if (batch && options.apiKey !== undefined) {
          // Explicit empty flag means "use environment variable / no stored key".
        } else if (batch) {
          // Batch mode with a provider flag: rely on environment variables unless --api-key was given.
        } else if (keyOptional) {
          if (keyEnv && env[keyEnv]) {
            const answer = await ask(
              `API key (press Enter to use $${keyEnv} from the environment, or paste a key)`,
            );
            if (answer) apiKey = answer;
          } else if (provider.custom) {
            const answer = await ask(`API key (optional)`, "");
            if (answer) apiKey = answer;
          }
        } else if (keyEnv && env[keyEnv]) {
          const answer = await ask(
            `API key (press Enter to use $${keyEnv} from the environment, or paste a key)`,
          );
          if (answer) apiKey = answer;
        } else {
          const answer = await ask(`API key (leave blank to set $${keyEnv ?? "API_KEY"} later)`);
          if (answer) apiKey = answer;
          if (!apiKey) {
            output.write(`No key saved; set ${keyEnv ?? "the provider API key"} before using this provider.\n`);
          }
        }
      }
    }

    const presetDefaultModel = defaultModelForProvider(provider);
    let modelInput = options.model?.trim();
    if (provider.type === "mock" && !modelInput) modelInput = "echo";

    let discovered: DiscoveredModel[] = [];
    let discoveryError: string | undefined;
    // Only query the provider when we need help picking a model.
    if (!modelInput && provider.type !== "mock") {
      try {
        const probeConfig: FreeCodeConfig = {
          provider: {
            [providerId]: {
              type: provider.type,
              ...(baseURL ? { baseURL } : {}),
              ...(apiKey ? { apiKey } : {}),
            },
          },
        };
        const resolved = resolveProviderConfig(probeConfig, providerId, env);
        discovered = await fetchProviderModels(resolved, { timeoutMs: options.timeoutMs ?? 8_000 });
      } catch (error) {
        discoveryError = error instanceof Error ? error.message : String(error);
      }
    }

    if (!modelInput) {
      if (batch) {
        if (!presetDefaultModel) {
          throw new Error(`Provider ${provider.key} requires --model provider/model.`);
        }
        modelInput = presetDefaultModel;
      } else if (provider.type === "mock") {
        modelInput = "echo";
      } else {
        const defaultBare = presetDefaultModel || discovered[0]?.id || "";
        if (discoveryError) {
          output.write(`Could not list models (${discoveryError}); enter a model ID manually.\n`);
        } else if (discovered.length > 0) {
          output.write(`Found ${discovered.length} model${discovered.length === 1 ? "" : "s"}.\n`);
        }
        if (discovered.length > 8) {
          const query = await ask(
            `Filter models (for example "free", "claude", "coder"; blank to enter an ID)`,
          );
          const filtered = query ? filterDiscovered(discovered, query) : discovered;
          const shown = filtered.slice(0, 20);
          if (shown.length === 0) {
            output.write(`No models match "${query}".\n`);
          } else {
            output.write(
              `${filtered.length > shown.length ? `Showing first ${shown.length} of ${filtered.length}` : `Models (${shown.length})`}:\n`,
            );
            for (let i = 0; i < shown.length; i++) {
              output.write(`  ${String(i + 1).padStart(2)}. ${formatDiscoveredChoice(shown[i]!)}\n`);
            }
            let answer = await ask(`Model number or ID`, defaultBare || String(shown[0]!.id));
            if (/^[0-9]+$/.test(answer)) {
              const picked = shown[Number(answer) - 1];
              if (picked) answer = picked.id;
            }
            modelInput = answer;
          }
        }
        if (!modelInput) {
          output.write(
            `Suggested models: ${discovered.length > 0 ? discovered.slice(0, 8).map((m) => m.id).join(", ") : (preset?.models ?? []).join(", ")}\n`,
          );
          modelInput = await ask(`Model ID`, defaultBare);
          if (/^[0-9]+$/.test(modelInput) && discovered.length > 0) {
            const picked = discovered[Number(modelInput) - 1];
            if (picked) modelInput = picked.id;
          }
        }
        if (!modelInput) {
          throw new Error("No model selected. Pass --model provider/model or choose a provider default.");
        }
      }
    }

    const modelRef = normalizeModelInput(providerId, modelInput);
    let smallModelRef = "";
    if (options.smallModel !== undefined) {
      smallModelRef = options.smallModel.trim()
        ? normalizeModelInput(providerId, options.smallModel)
        : "";
    } else if (!batch && provider.type !== "mock") {
      const answer = await ask(
        `Small/fast model for session titles and compaction (optional, same provider; blank to skip)`,
        "",
      );
      smallModelRef = answer ? normalizeModelInput(providerId, answer) : "";
    }

    let autoApprove: boolean | undefined;
    if (options.auto) autoApprove = true;
    else if (!batch && provider.type !== "mock") {
      const answer = await ask(`Auto-approve "ask" permissions by default? [y/N]`, "n");
      autoApprove = /^y(es)?$/i.test(answer);
    }

    const existing = await readRawConfig(targetPath);
    const next = { ...existing };
    next.model = modelRef;
    if (smallModelRef) next.smallModel = smallModelRef;
    else if (provider.type === "mock") delete next.smallModel;
    else delete next.smallModel;

    if (providerId !== "mock") {
      const providers = isRecord(existing.provider) ? { ...existing.provider } : {};
      const prior = isRecord(providers[providerId]) ? { ...providers[providerId] } : {};
      const entry: Record<string, unknown> = { ...prior };
      if (!preset || provider.custom || provider.key === "ollama") entry.type = provider.type;
      if (baseURL) entry.baseURL = baseURL;
      if (apiKey) entry.apiKey = apiKey;
      if (entry.type === undefined && !preset) entry.type = provider.type;
      if (entry.type === undefined && preset) delete entry.type;
      providers[providerId] = entry;
      next.provider = providers;
    }
    if (autoApprove !== undefined) next.autoApprove = autoApprove;

    // Validate the provider/model pair before writing.
    const candidate = next as FreeCodeConfig;
    resolveProviderConfig(candidate, providerId, env);
    if (!/^[^/]+\/.+$/.test(modelRef)) {
      throw new Error(`Invalid model "${modelRef}". Expected provider/model.`);
    }

    await writeRawConfig(targetPath, next);

    output.write(`\nSaved configuration to ${targetPath}\n`);
    output.write(`  model: ${modelRef}\n`);
    if (smallModelRef) output.write(`  smallModel: ${smallModelRef}\n`);
    if (apiKey) output.write(`  API key stored in the config file (mode 0600 on POSIX)\n`);
    output.write(`\nNext steps:\n`);
    output.write(`  freecode                         start an interactive session\n`);
    output.write(`  freecode run "hello"             run a one-shot prompt\n`);
    output.write(`  freecode serve                   open the web UI/PWA on desktop and phones\n`);
    if (modelRef.startsWith("mock/")) {
      output.write(`  (offline demo model — no API key needed)\n`);
    }
    return 0;
  } finally {
    rl.close();
  }
}

export function initProviderKeys(): string[] {
  return SETUP_PROVIDERS.map((provider) => provider.key);
}

/** Short prompt used by CLI help/error messages to point at guided setup. */
export const INIT_HINT =
  "Run `freecode init` for guided provider/model setup, or configure environment variables such as OPENROUTER_API_KEY.";
