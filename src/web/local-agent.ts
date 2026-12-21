import type { AgentEvent, PermissionRequest, Provider } from "../core/types.ts";
import { runAgent, type AgentRunResult } from "../core/agent.ts";
import { resolveModel } from "../core/config.ts";
import { createProvider } from "../core/provider/index.ts";
import { createCoreToolRegistry } from "../core/tools/registry.ts";
import { createSubagentTool } from "../core/tools/subagent.ts";
import { buildSystemPrompt } from "../core/system-prompt.ts";
import type { MemoryWorkspaceFs } from "../core/virtual-fs.ts";
import type { Session } from "../core/types.ts";
import type { WebSettings } from "./settings.ts";
import { buildLocalConfig, localModelRef, validateLocalSettings } from "./settings.ts";

export const BROWSER_WORKSPACE_CWD = "/";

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

export function createLocalProvider(settings: WebSettings): Provider {
  validateLocalSettings(settings);
  const config = buildLocalConfig(settings);
  const resolved = resolveModel(config, localModelRef(settings), {});
  return createProvider(resolved.providerConfig);
}

export async function runLocalAgent(options: LocalRunOptions): Promise<AgentRunResult> {
  const { settings, workspace, session } = options;
  validateLocalSettings(settings);
  const config = buildLocalConfig(settings);
  const modelRef = localModelRef(settings);
  const resolved = resolveModel(config, modelRef, {});
  const provider = createProvider(resolved.providerConfig);
  const tools = createCoreToolRegistry(workspace, { webFetch: true });
  const systemPrompt = buildSystemPrompt({
    cwd: BROWSER_WORKSPACE_CWD,
    platform: browserPlatform(),
    toolNames: [...tools.names(), "task"],
    hasBash: false,
    browserWorkspace: true,
  });
  tools.register(
    createSubagentTool({
      provider,
      model: resolved.ref,
      systemPrompt,
      tools: () => tools.list(),
      permission: { webfetch: "ask" },
      maxTokens: config.agent?.maxTokens,
    }),
  );

  if (!session.cwd) session.cwd = BROWSER_WORKSPACE_CWD;
  let titleModel: { provider: Provider; model: string } | undefined;
  if (config.smallModel) {
    const titleResolved = resolveModel(config, config.smallModel, {});
    titleModel = {
      provider: createProvider(titleResolved.providerConfig),
      model: titleResolved.model,
    };
  }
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
      titleModel,
      onEvent: options.onEvent,
      saveSession: options.saveSession,
      signal: options.signal,
    },
    options.prompt,
  );
}
