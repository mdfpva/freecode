import type { AgentEvent, PermissionRequest, Provider } from "../core/types.ts";
import { runAgent, type AgentCompactionOptions, type AgentRunResult } from "../core/agent.ts";
import { compactSession, type CompactionResult } from "../core/compaction.ts";
import { resolveModel, resolveProviderConfig } from "../core/config.ts";
import type { DiscoveredModel, DiscoverModelsOptions } from "../core/model-catalog.ts";
import { fetchProviderModels } from "../core/model-catalog.ts";
import { getCachedProvider, providerConfigSignature } from "../core/provider/index.ts";
import { createCoreToolRegistry } from "../core/tools/registry.ts";
import { createSubagentTool } from "../core/tools/subagent.ts";
import { buildSystemPrompt } from "../core/system-prompt.ts";
import type { MemoryWorkspaceFs } from "../core/virtual-fs.ts";
import type { Session } from "../core/types.ts";
import type { WebSettings } from "./settings.ts";
import { buildLocalConfig, getProviderChoice, localModelRef, validateLocalSettings } from "./settings.ts";

export const BROWSER_WORKSPACE_CWD = "/";

/** Browser-process cache so active-account rotation persists across local-mode prompts. */
const localProviderCache = new Map<string, Provider>();

function browserPlatform(): string {
  if (typeof navigator === "undefined") return "browser";
  return `browser (${navigator.platform || "web"})`;
}

export interface LocalRunOptions {
  settings: WebSettings;
  workspace: MemoryWorkspaceFs;
  session: Session;
  prompt: string;
  signal?: AbortSignal;
  askPermission?: (request: PermissionRequest) => Promise<boolean>;
  onEvent: (event: AgentEvent) => void;
  saveSession: (session: Session) => Promise<void>;
}

/** Fetch live models for the current local-mode provider form values. */
export async function discoverLocalModels(
  settings: WebSettings,
  options: DiscoverModelsOptions = {},
): Promise<DiscoveredModel[]> {
  const choice = getProviderChoice(settings.providerId);
  if (choice.type !== "mock" && !settings.baseURL.trim() && !choice.baseURL) {
    throw new Error(`Base URL is required for ${choice.label}.`);
  }
  const config = buildLocalConfig({ ...settings, providerId: choice.id, providerType: choice.type });
  const resolved = resolveProviderConfig(config, choice.id, {});
  return await fetchProviderModels(resolved, options);
}

export function createLocalProvider(settings: WebSettings): Provider {
  validateLocalSettings(settings);
  const config = buildLocalConfig(settings);
  const resolved = resolveModel(config, localModelRef(settings), {});
  return getCachedProvider(localProviderCache, resolved.providerConfig);
}

export async function runLocalAgent(options: LocalRunOptions): Promise<AgentRunResult> {
  const { settings, workspace, session } = options;
  validateLocalSettings(settings);
  const config = buildLocalConfig(settings);
  const modelRef = localModelRef(settings);
  const resolved = resolveModel(config, modelRef, {});
  const provider = getCachedProvider(localProviderCache, resolved.providerConfig);
  const tools = createCoreToolRegistry(workspace, { webFetch: true });
  const systemPrompt = buildSystemPrompt({
    cwd: BROWSER_WORKSPACE_CWD,
    platform: browserPlatform(),
    toolNames: [...tools.names(), "task"],
    hasBash: false,
    browserWorkspace: true,
  });
  if (!session.cwd) session.cwd = BROWSER_WORKSPACE_CWD;
  const compaction: AgentCompactionOptions = {};
  if (config.smallModel) {
    const titleResolved = resolveModel(config, config.smallModel, {});
    compaction.model = {
      provider:
        providerConfigSignature(titleResolved.providerConfig) === providerConfigSignature(resolved.providerConfig)
          ? provider
          : getCachedProvider(localProviderCache, titleResolved.providerConfig),
      model: titleResolved.model,
    };
  }
  if (config.agent?.compactThreshold !== undefined) {
    compaction.threshold = config.agent.compactThreshold;
  }
  if (config.agent?.compactKeepTokens !== undefined) {
    compaction.keepTokens = config.agent.compactKeepTokens;
  }
  tools.register(
    createSubagentTool({
      provider,
      model: resolved.ref,
      systemPrompt,
      tools: () => tools.list(),
      permission: { webfetch: "ask" },
      maxTokens: config.agent?.maxTokens,
      compaction,
    }),
  );

  return await runAgent(
    {
      provider,
      model: resolved.ref,
      systemPrompt,
      tools,
      session,
      maxSteps: 24,
      maxTokens: config.agent?.maxTokens,
      permission: { webfetch: "ask" },
      autoApprove: settings.autoApprove,
      planMode: settings.planMode,
      askPermission: options.askPermission,
      titleModel: compaction.model,
      compaction,
      onEvent: options.onEvent,
      saveSession: options.saveSession,
      signal: options.signal,
    },
    options.prompt,
  );
}

/** Summarize older turns of a local-mode session in place using the title model or main model. */
export async function compactLocalSession(options: {
  settings: WebSettings;
  session: Session;
  signal?: AbortSignal;
}): Promise<CompactionResult> {
  validateLocalSettings(options.settings);
  const config = buildLocalConfig(options.settings);
  const summaryRef = config.smallModel ?? localModelRef(options.settings);
  const resolved = resolveModel(config, summaryRef, {});
  const provider = getCachedProvider(localProviderCache, resolved.providerConfig);
  return compactSession(options.session, {
    provider,
    model: resolved.model,
    keepTokens: config.agent?.compactKeepTokens,
    force: true,
    signal: options.signal,
  });
}
