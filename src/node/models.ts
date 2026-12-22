import type { FreeCodeConfig, ResolvedProviderConfig } from "../core/config.ts";
import {
  detectDefaultModel,
  providerHasCredentials,
  resolveProviderConfig,
} from "../core/config.ts";
import { createAbortError, isAbortError, throwIfAborted } from "../core/abort.ts";
import { PROVIDER_PRESETS, getPreset } from "../core/models.ts";
import type { DiscoveredModel, DiscoverModelsOptions } from "../core/model-catalog.ts";
import { fetchProviderModels } from "../core/model-catalog.ts";

export interface ModelOption {
  ref: string;
  provider: string;
  model: string;
  label: string;
  available: boolean;
  isDefault: boolean;
  source: "preset" | "custom" | "discovered";
  note?: string;
  apiKeyEnv?: string;
  name?: string;
  contextLength?: number;
  promptPricePerMillion?: number;
  completionPricePerMillion?: number;
  free?: boolean;
}

type Env = Record<string, string | undefined>;

export function listModelOptions(config: FreeCodeConfig, env: Env = process.env): ModelOption[] {
  const defaultRef = detectDefaultModel(config, env);
  const providerIds = new Set<string>(Object.keys(PROVIDER_PRESETS));
  for (const id of Object.keys(config.provider ?? {})) providerIds.add(id.toLowerCase());

  const options: ModelOption[] = [];
  const seen = new Set<string>();

  for (const rawId of providerIds) {
    const lower = rawId.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    let resolved: ResolvedProviderConfig;
    try {
      resolved = resolveProviderConfig(config, lower, env);
    } catch {
      continue;
    }
    const preset = getPreset(lower);
    const user = Object.entries(config.provider ?? {}).find(
      ([key]) => key.toLowerCase() === lower,
    )?.[1];
    const models = resolved.models.length > 0
      ? resolved.models
      : resolved.defaultModel
        ? [resolved.defaultModel]
        : [];
    const available = providerHasCredentials(resolved);
    for (const model of models) {
      const ref = `${resolved.id}/${model}`;
      const option: ModelOption = {
        ref,
        provider: resolved.id,
        model,
        label: preset?.label ?? resolved.id,
        available,
        isDefault: ref === defaultRef,
        source: preset ? "preset" : "custom",
      };
      if (preset?.note) option.note = preset.note;
      if (resolved.apiKeyEnv) option.apiKeyEnv = resolved.apiKeyEnv;
      options.push(option);
    }
    if (user?.defaultModel) {
      const ref = `${resolved.id}/${user.defaultModel}`;
      if (!options.some((option) => option.ref === ref)) {
        const option: ModelOption = {
          ref,
          provider: resolved.id,
          model: user.defaultModel,
          label: preset?.label ?? resolved.id,
          available,
          isDefault: ref === defaultRef,
          source: preset ? "preset" : "custom",
        };
        if (preset?.note) option.note = preset.note;
        if (resolved.apiKeyEnv) option.apiKeyEnv = resolved.apiKeyEnv;
        options.push(option);
      }
    }
  }

  return options;
}

export interface DiscoverModelOptions extends DiscoverModelsOptions {
  /** Query only this provider id (may be a preset or a configured custom provider). */
  provider?: string;
  /** Keep only models marked free (OpenRouter `:free` / zero pricing). */
  freeOnly?: boolean;
}

export interface DiscoverModelResult {
  models: ModelOption[];
  warnings: string[];
}

function discoveredToOption(
  resolved: ResolvedProviderConfig,
  presetLabel: string | undefined,
  model: DiscoveredModel,
  defaultRef: string | undefined,
  apiKeyEnv: string | undefined,
): ModelOption {
  const option: ModelOption = {
    ref: `${resolved.id}/${model.id}`,
    provider: resolved.id,
    model: model.id,
    label: presetLabel ?? resolved.id,
    available: true,
    isDefault: `${resolved.id}/${model.id}` === defaultRef,
    source: "discovered",
  };
  if (model.name) option.name = model.name;
  if (model.contextLength !== undefined) option.contextLength = model.contextLength;
  if (model.promptPricePerMillion !== undefined) {
    option.promptPricePerMillion = model.promptPricePerMillion;
  }
  if (model.completionPricePerMillion !== undefined) {
    option.completionPricePerMillion = model.completionPricePerMillion;
  }
  if (model.free) option.free = true;
  if (apiKeyEnv) option.apiKeyEnv = apiKeyEnv;
  return option;
}

/**
 * Query live model lists from providers. With no explicit provider, query providers that have
 * credentials or appear explicitly in config (for local/custom endpoints); an explicit provider
 * is queried even without a key or config entry (useful for OpenRouter's public catalog). Failed
 * providers become warnings, never errors.
 */
export async function discoverModelOptions(
  config: FreeCodeConfig,
  env: Env = process.env,
  options: DiscoverModelOptions = {},
): Promise<DiscoverModelResult> {
  throwIfAborted(options.signal);
  const defaultRef = detectDefaultModel(config, env);
  const explicit = options.provider?.trim().toLowerCase();
  const candidates: Array<{ id: string; resolved: ResolvedProviderConfig; explicit: boolean }> = [];

  if (explicit) {
    const configuredIds = Object.keys(config.provider ?? {});
    const id = configuredIds.find((key) => key.toLowerCase() === explicit) ?? explicit;
    const resolved = resolveProviderConfig(config, id, env);
    candidates.push({ id: resolved.id, resolved, explicit: true });
  } else {
    const ids = new Set<string>([...Object.keys(PROVIDER_PRESETS), ...Object.keys(config.provider ?? {})]);
    const seen = new Set<string>();
    for (const rawId of ids) {
      const lower = rawId.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      let resolved: ResolvedProviderConfig;
      try {
        resolved = resolveProviderConfig(config, rawId, env);
      } catch {
        continue;
      }
      if (resolved.type === "mock") continue;
      const explicitlyConfigured = Object.keys(config.provider ?? {}).some(
        (key) => key.toLowerCase() === lower,
      );
      // Query providers with credentials or explicit configuration; skip unconfigured presets
      // (including Ollama) unless an API key is available or the provider appears in config.
      if (!resolved.apiKey && !explicitlyConfigured) continue;
      candidates.push({ id: resolved.id, resolved, explicit: false });
    }
  }

  const warnings: string[] = [];
  const models: ModelOption[] = [];
  const results = await Promise.allSettled(
    candidates.map(async (candidate) => ({
      candidate,
      discovered: await fetchProviderModels(candidate.resolved, {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      }),
    })),
  );
  for (let i = 0; i < results.length; i++) {
    const result = results[i]!;
    const candidate = candidates[i]!;
    if (result.status === "rejected") {
      // Aborting is not a provider failure; let callers stop.
      if (options.signal?.aborted) throw createAbortError();
      if (isAbortError(result.reason)) throw result.reason;
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      warnings.push(`${candidate.resolved.id}: ${reason}`);
      continue;
    }
    const preset = getPreset(candidate.resolved.id);
    for (const model of result.value.discovered) {
      if (options.freeOnly && !model.free) continue;
      models.push(
        discoveredToOption(
          candidate.resolved,
          preset?.label,
          model,
          defaultRef,
          candidate.resolved.apiKeyEnv,
        ),
      );
    }
  }
  throwIfAborted(options.signal);
  return { models, warnings };
}
