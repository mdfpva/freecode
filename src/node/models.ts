import type { FreeCodeConfig, ResolvedProviderConfig } from "../core/config.ts";
import {
  detectDefaultModel,
  providerHasCredentials,
  resolveProviderConfig,
} from "../core/config.ts";
import { PROVIDER_PRESETS, getPreset } from "../core/models.ts";

export interface ModelOption {
  ref: string;
  provider: string;
  model: string;
  label: string;
  available: boolean;
  isDefault: boolean;
  source: "preset" | "custom";
  note?: string;
  apiKeyEnv?: string;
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
