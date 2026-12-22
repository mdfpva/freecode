import type { PermissionConfig, ProviderType } from "./types.ts";
import { PROVIDER_PRESETS, getPreset, parseModelRef } from "./models.ts";

export interface ProviderAccountConfig {
  label?: string;
  /** Literal API key or `${ENV_VAR}` reference. */
  apiKey?: string;
  /** Name of an environment variable containing the key. */
  apiKeyEnv?: string;
}

export interface ProviderUserConfig {
  type?: ProviderType;
  baseURL?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  /** Additional accounts for the same provider; tried after the primary key and rotated automatically. */
  accounts?: ProviderAccountConfig[];
  headers?: Record<string, string>;
  models?: string[];
  defaultModel?: string;
  enabled?: boolean;
}

export interface McpServerConfig {
  type?: "local" | "remote";
  command?: string | string[];
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface AgentConfig {
  maxSteps?: number;
  maxTokens?: number;
  systemPrompt?: string;
  /** Estimated-token threshold for automatic context compaction (0 disables auto compaction). */
  compactThreshold?: number;
  /** Estimated tokens of recent conversation kept verbatim after compaction. */
  compactKeepTokens?: number;
}

export interface ServerConfig {
  host?: string;
  port?: number;
  cors?: boolean;
  token?: string;
}

export interface FreeCodeConfig {
  model?: string;
  smallModel?: string;
  provider?: Record<string, ProviderUserConfig>;
  permission?: PermissionConfig;
  instructions?: string[];
  mcp?: Record<string, McpServerConfig>;
  agent?: AgentConfig;
  server?: ServerConfig;
  autoApprove?: boolean;
}

export type ProviderAccountSource = "apiKey" | "apiKeyEnv" | "environment" | "account";

export interface ResolvedProviderAccount {
  label?: string;
  apiKey: string;
  apiKeyEnv?: string;
  source: ProviderAccountSource;
  /** Index into `provider.<id>.accounts` when source === "account". */
  accountIndex?: number;
}

export interface ResolvedProviderConfig {
  id: string;
  type: ProviderType;
  baseURL?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  /** All usable keys for this provider in preference order. */
  accounts: ResolvedProviderAccount[];
  headers: Record<string, string>;
  models: string[];
  defaultModel?: string;
  isMock: boolean;
}

export function expandEnv(value: string | undefined, env: Record<string, string | undefined>): string | undefined {
  if (value === undefined) return undefined;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? "");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(override)) {
    if (Array.isArray(base) && Array.isArray(override)) {
      return [...base, ...override];
    }
    return override;
  }
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    result[key] = key in result ? deepMerge(result[key], value) : value;
  }
  return result;
}

export function mergeConfig(base: FreeCodeConfig, override: FreeCodeConfig): FreeCodeConfig {
  const merged = deepMerge(base, override) as FreeCodeConfig;
  if (Array.isArray(base.instructions) && Array.isArray(override.instructions)) {
    merged.instructions = [...new Set([...base.instructions, ...override.instructions])];
  }
  return merged;
}

function findProviderUserConfig(
  config: FreeCodeConfig,
  id: string,
): ProviderUserConfig | undefined {
  if (!config.provider) return undefined;
  const lower = id.toLowerCase();
  for (const [key, value] of Object.entries(config.provider)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

export function resolveProviderConfig(
  config: FreeCodeConfig,
  id: string,
  env: Record<string, string | undefined> = {},
): ResolvedProviderConfig {
  const preset = getPreset(id);
  const user = findProviderUserConfig(config, id);
  if (!preset && !user) {
    throw new Error(
      `Unknown provider "${id}". Built-in providers: ${Object.keys(PROVIDER_PRESETS).join(", ")}. ` +
        `Add a definition under "provider.${id}" in freecode.json for a custom endpoint.`,
    );
  }
  if (!preset && user && !user.type) {
    throw new Error(`Custom provider "${id}" must set "type" to "openai", "anthropic", or "mock".`);
  }
  const type: ProviderType = user?.type ?? preset!.type;
  const baseURL =
    type === "mock"
      ? undefined
      : expandEnv(user?.baseURL ?? preset?.baseURL, env)?.replace(/\/+$/, "");
  if (type !== "mock" && !baseURL) {
    throw new Error(`Provider "${id}" has no baseURL configured.`);
  }
  const apiKeyEnv = user?.apiKeyEnv ?? preset?.apiKeyEnv;
  const accounts: ResolvedProviderAccount[] = [];
  const seenByKey = new Map<string, ResolvedProviderAccount>();
  const addAccount = (account: ResolvedProviderAccount): void => {
    if (!account.apiKey || seenByKey.has(account.apiKey)) return;
    seenByKey.set(account.apiKey, account);
    accounts.push(account);
  };
  if (user?.apiKey !== undefined) {
    const expanded = expandEnv(user.apiKey, env);
    if (expanded) {
      addAccount({ apiKey: expanded, apiKeyEnv: user.apiKeyEnv, source: "apiKey" });
    }
  } else if (apiKeyEnv) {
    const fromEnv = env[apiKeyEnv] || undefined;
    if (fromEnv) {
      addAccount({
        apiKey: fromEnv,
        apiKeyEnv,
        source: user?.apiKeyEnv !== undefined ? "apiKeyEnv" : "environment",
      });
    }
  }
  const configuredAccounts = Array.isArray(user?.accounts) ? user.accounts : [];
  configuredAccounts.forEach((account, index) => {
    if (!account || typeof account !== "object") return;
    const label =
      typeof account.label === "string" && account.label.trim() ? account.label.trim() : undefined;
    const entryEnv =
      typeof account.apiKeyEnv === "string" && account.apiKeyEnv.trim()
        ? account.apiKeyEnv.trim()
        : undefined;
    let key: string | undefined;
    if (account.apiKey !== undefined) {
      const expanded = expandEnv(account.apiKey, env);
      key = expanded === "" ? undefined : expanded;
    } else if (entryEnv) {
      key = env[entryEnv] || undefined;
    }
    if (!key) return;
    addAccount({
      label,
      apiKey: key,
      apiKeyEnv: entryEnv,
      source: "account",
      accountIndex: index,
    });
  });
  const headers: Record<string, string> = {};
  if (user?.headers) {
    for (const [key, value] of Object.entries(user.headers)) {
      headers[key] = expandEnv(String(value), env) ?? "";
    }
  }
  let models = user?.models ?? preset?.models ?? [];
  if (models.length === 0 && user?.defaultModel) models = [user.defaultModel];
  const defaultModel = user?.defaultModel ?? preset?.defaultModel ?? models[0];
  return {
    id: preset?.id ?? id,
    type,
    baseURL,
    apiKey: accounts[0]?.apiKey,
    apiKeyEnv,
    accounts,
    headers,
    models,
    defaultModel,
    isMock: type === "mock",
  };
}

export function providerHasCredentials(resolved: ResolvedProviderConfig): boolean {
  if (resolved.type === "mock") return true;
  const preset = getPreset(resolved.id);
  if (resolved.accounts.length > 0 || resolved.apiKey) return true;
  if (preset?.apiKeyOptional) return true;
  // Custom providers (not built-in presets) often run locally without auth.
  return !preset;
}

export function assertProviderReady(resolved: ResolvedProviderConfig): void {
  if (providerHasCredentials(resolved)) return;
  const envName = resolved.apiKeyEnv ?? `${resolved.id.toUpperCase()}_API_KEY`;
  throw new Error(
    `Provider "${resolved.id}" requires an API key. Set ${envName} or "provider.${resolved.id}.apiKey"/"provider.${resolved.id}.accounts" in freecode.json, or run \`freecode init\` (or \`freecode auth login openrouter\` / \`freecode auth add ${resolved.id} --api-key <key>\`).`,
  );
}

export function detectDefaultModel(
  config: FreeCodeConfig,
  env: Record<string, string | undefined> = {},
): string | undefined {
  if (config.model) return config.model;
  if (env.FREECODE_MODEL) return env.FREECODE_MODEL;

  // Explicitly configured custom providers with a default model.
  if (config.provider) {
    for (const [id, user] of Object.entries(config.provider)) {
      if (user.enabled === false) continue;
      if (!user.defaultModel) {
        const preset = getPreset(id);
        if (!preset?.defaultModel) continue;
      }
      const preset = getPreset(id);
      const defaultModel = user.defaultModel ?? preset?.defaultModel;
      if (!defaultModel) continue;
      const hasAccountKey =
        Array.isArray(user.accounts) &&
        user.accounts.some((account) => {
          if (!account || typeof account !== "object") return false;
          if (account.apiKey !== undefined) {
            const expanded = expandEnv(account.apiKey, env);
            return Boolean(expanded && expanded.length > 0);
          }
          return Boolean(account.apiKeyEnv && env[account.apiKeyEnv]);
        });
      const keyAvailable = Boolean(
        user.apiKey ||
          (user.apiKeyEnv && env[user.apiKeyEnv]) ||
          (preset?.apiKeyEnv && env[preset.apiKeyEnv]) ||
          hasAccountKey ||
          preset?.apiKeyOptional ||
          !preset,
      );
      if (keyAvailable) return `${id}/${defaultModel}`;
    }
  }

  const order = ["anthropic", "openai", "openrouter", "deepseek", "groq", "mistral", "xai"];
  for (const id of order) {
    const preset = PROVIDER_PRESETS[id]!;
    if (preset.apiKeyEnv && env[preset.apiKeyEnv] && preset.defaultModel) {
      return `${id}/${preset.defaultModel}`;
    }
  }
  if (env.OLLAMA_HOST) {
    const preset = PROVIDER_PRESETS.ollama!;
    return `ollama/${preset.defaultModel}`;
  }
  return undefined;
}

export interface ResolvedModel {
  ref: string;
  provider: string;
  model: string;
  providerConfig: ResolvedProviderConfig;
}

export function resolveModel(
  config: FreeCodeConfig,
  explicitModel: string | undefined,
  env: Record<string, string | undefined> = {},
): ResolvedModel {
  const ref = explicitModel?.trim() || detectDefaultModel(config, env);
  if (!ref) {
    throw new Error(
      "No model configured. Run `freecode init` for guided setup, or pass --model provider/model, set FREECODE_MODEL, " +
        "add \"model\" to freecode.json, or set a provider API key such as ANTHROPIC_API_KEY or OPENAI_API_KEY. " +
        "For an offline demo try: --model mock/echo",
    );
  }
  const { provider, model } = parseModelRef(ref);
  const providerConfig = resolveProviderConfig(config, provider, env);
  return { ref, provider: providerConfig.id, model, providerConfig };
}

export function redactConfig(config: FreeCodeConfig): FreeCodeConfig {
  const copy = structuredClone(config);
  if (copy.provider) {
    for (const entry of Object.values(copy.provider)) {
      if (!entry) continue;
      if (entry.apiKey) entry.apiKey = "***";
      if (Array.isArray(entry.accounts)) {
        for (const account of entry.accounts) {
          if (account?.apiKey) account.apiKey = "***";
        }
      }
    }
  }
  if (copy.server?.token) copy.server.token = "***";
  if (copy.mcp) {
    for (const server of Object.values(copy.mcp)) {
      if (!server) continue;
      if (server.headers) {
        for (const key of Object.keys(server.headers)) server.headers[key] = "***";
      }
      if (server.env) {
        for (const key of Object.keys(server.env)) server.env[key] = "***";
      }
    }
  }
  return copy;
}
