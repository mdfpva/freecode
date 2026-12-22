import os from "node:os";
import path from "node:path";
import type { FreeCodeConfig, ResolvedProviderConfig } from "../core/config.ts";
import type { ResolvedModel } from "../core/config.ts";
import { resolveModel } from "../core/config.ts";
import type { InstructionFile, Provider } from "../core/types.ts";
import type { AgentCompactionOptions, AgentTitleModel } from "../core/agent.ts";
import {
  createProvider,
  getCachedProvider,
  providerConfigSignature,
  type CreateProviderOptions,
} from "../core/provider/index.ts";
import { ToolRegistry, createCoreToolRegistry } from "../core/tools/registry.ts";
import { createSubagentTool } from "../core/tools/subagent.ts";
import { buildSystemPrompt } from "../core/system-prompt.ts";
import { NodeWorkspaceFs } from "./node-fs.ts";
import { createBashTool } from "./tools/bash.ts";
import { loadInstructions } from "./instructions.ts";
import { connectMcpServers } from "./mcp.ts";

type Env = Record<string, string | undefined>;

export interface NodeTooling {
  cwd: string;
  workspace: NodeWorkspaceFs;
  tools: ToolRegistry;
}

export function createNodeTooling(cwd: string): NodeTooling {
  const resolvedCwd = path.resolve(cwd);
  const workspace = new NodeWorkspaceFs(resolvedCwd);
  const tools = createCoreToolRegistry(workspace, { webFetch: true });
  tools.register(createBashTool({ rootDir: resolvedCwd }));
  return { cwd: resolvedCwd, workspace, tools };
}

export interface NodeRuntime extends NodeTooling {
  config: FreeCodeConfig;
  env: Env;
  instructions: InstructionFile[];
  systemPrompt: string;
  model: ResolvedModel;
  provider: Provider;
  /** Optional model used for generated session titles (`config.smallModel`). */
  titleModel?: AgentTitleModel;
  /** Automatic/manual context compaction settings resolved from config. */
  compaction: AgentCompactionOptions;
  /** Non-fatal MCP connection problems to show to the user. */
  mcpWarnings: string[];
  /** All non-fatal startup warnings (MCP plus optional models). */
  warnings: string[];
  /** Closes MCP server connections (safe to call more than once). */
  close: () => Promise<void>;
}

export async function createNodeRuntime(options: {
  cwd?: string;
  config?: FreeCodeConfig;
  env?: Env;
  modelRef?: string;
  /** Optional process-level cache so key-account rotation persists across runs. */
  providerCache?: Map<string, Provider>;
  /** Optional hook notified when an account rotates due to quota/rate-limit/auth failure. */
  onAccountSwitch?: CreateProviderOptions["onAccountSwitch"];
} = {}): Promise<NodeRuntime> {
  const env = options.env ?? process.env;
  const config = options.config ?? {};
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const model = resolveModel(config, options.modelRef, env);
  const providerOptions: CreateProviderOptions = {
    onAccountSwitch: options.onAccountSwitch,
  };
  const resolveProvider = (resolved: ResolvedProviderConfig): Provider =>
    options.providerCache
      ? getCachedProvider(options.providerCache, resolved, providerOptions)
      : createProvider(resolved, providerOptions);
  const provider = resolveProvider(model.providerConfig);
  const tooling = createNodeTooling(cwd);
  const mcp = await connectMcpServers(config.mcp, { env, cwd });
  const warnings = [...mcp.warnings];
  try {
    for (const tool of mcp.tools) tooling.tools.register(tool);
    let titleModel: AgentTitleModel | undefined;
    if (config.smallModel?.trim()) {
      try {
        const resolvedTitle = resolveModel(config, config.smallModel, env);
        const shareMain =
          providerConfigSignature(resolvedTitle.providerConfig) ===
          providerConfigSignature(model.providerConfig);
        titleModel = {
          provider: shareMain ? provider : resolveProvider(resolvedTitle.providerConfig),
          model: resolvedTitle.model,
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warnings.push(`smallModel "${config.smallModel}" unavailable: ${reason}`);
      }
    }
    const compaction: AgentCompactionOptions = {};
    if (titleModel) compaction.model = titleModel;
    if (config.agent?.compactThreshold !== undefined) {
      compaction.threshold = config.agent.compactThreshold;
    }
    if (config.agent?.compactKeepTokens !== undefined) {
      compaction.keepTokens = config.agent.compactKeepTokens;
    }
    const instructions = await loadInstructions(cwd, config.instructions ?? [], env);
    const systemPrompt = buildSystemPrompt({
      cwd,
      platform: `${os.platform()} (${os.arch()})`,
      instructions,
      customPrompt: config.agent?.systemPrompt,
      toolNames: [...tooling.tools.names(), "task"],
      hasBash: true,
    });
    tooling.tools.register(
      createSubagentTool({
        provider,
        model: model.ref,
        systemPrompt,
        tools: () => tooling.tools.list(),
        permission: config.permission,
        maxTokens: config.agent?.maxTokens,
        maxSteps: config.agent?.maxSteps,
        compaction,
      }),
    );
    return {
      ...tooling,
      config,
      env,
      instructions,
      systemPrompt,
      model,
      provider,
      titleModel,
      compaction,
      mcpWarnings: mcp.warnings,
      warnings,
      close: mcp.close,
    };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}
