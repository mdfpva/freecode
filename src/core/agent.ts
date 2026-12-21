import type {
  AgentEvent,
  AgentEventMap,
  AgentEventType,
  ChatMessage,
  PermissionConfig,
  PermissionRequest,
  Provider,
  Session,
  StoppedReason,
  Tool,
  ToolCall,
  ToolResult,
  Usage,
} from "./types.ts";
import type { ToolRegistry } from "./tools/registry.ts";
import { effectivePermission } from "./permissions.ts";
import { appendSessionMessage, deriveTitle } from "./session.ts";
import { generateSessionTitle } from "./title.ts";
import {
  DEFAULT_COMPACT_KEEP_TOKENS,
  DEFAULT_COMPACT_THRESHOLD,
  compactSession,
  effectiveKeepTokens,
  estimateContextTokens,
} from "./compaction.ts";
import { isAbortError, throwIfAborted } from "./abort.ts";

export interface AgentTitleModel {
  provider: Provider;
  model: string;
}

export interface AgentCompactionOptions {
  /** Model used to summarize older messages; defaults to the run's main model. */
  model?: AgentTitleModel;
  /** Estimated prompt-token threshold for automatic compaction; 0 disables auto compaction. */
  threshold?: number;
  /** Estimated tokens of recent turns kept verbatim after compaction. */
  keepTokens?: number;
}

export interface AgentRunOptions {
  provider: Provider;
  model: string;
  systemPrompt: string;
  tools: Tool[] | ToolRegistry;
  session: Session;
  maxSteps?: number;
  maxTokens?: number;
  permission?: PermissionConfig;
  autoApprove?: boolean;
  planMode?: boolean;
  askPermission?: (request: PermissionRequest) => Promise<boolean>;
  /** Optional model used to replace the first prompt's derived session title with a concise generated title. */
  titleModel?: AgentTitleModel;
  /** Automatic context compaction settings (enabled at DEFAULT_COMPACT_THRESHOLD by default). */
  compaction?: AgentCompactionOptions;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  saveSession?: (session: Session) => Promise<void>;
  signal?: AbortSignal;
}

export interface AgentRunResult {
  session: Session;
  finalText: string;
  stoppedReason: StoppedReason;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw || raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("tool arguments must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function summarizeArgs(args: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(args);
    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  } catch {
    return "";
  }
}

export async function runAgent(options: AgentRunOptions, prompt: string): Promise<AgentRunResult> {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error("Prompt must not be empty");
  }
  throwIfAborted(options.signal);
  const tools = Array.isArray(options.tools) ? options.tools : options.tools.list();
  const toolMap = new Map(tools.map((tool) => [tool.definition.name, tool]));
  const definitions = tools.map((tool) => tool.definition);
  const session = options.session;
  const maxSteps = Math.max(1, options.maxSteps ?? 40);
  const compactThreshold = options.compaction?.threshold ?? DEFAULT_COMPACT_THRESHOLD;
  const compactKeepTokens = options.compaction?.keepTokens ?? DEFAULT_COMPACT_KEEP_TOKENS;

  async function emit<K extends AgentEventType>(event: { type: K } & AgentEventMap[K]): Promise<void> {
    if (!options.onEvent) return;
    try {
      await options.onEvent(event as AgentEvent);
    } catch {
      // UI event handlers must not break the agent loop.
    }
  }

  async function save(): Promise<void> {
    if (options.saveSession) await options.saveSession(session);
  }

  session.model = options.model;
  const slash = options.model.indexOf("/");
  if (slash > 0) session.provider = options.model.slice(0, slash);
  // Sessions store the provider-qualified ref, but providers receive the bare model ID.
  const providerModel = slash > 0 ? options.model.slice(slash + 1) : options.model;

  const userMessage: ChatMessage = { role: "user", content: prompt };
  appendSessionMessage(session, userMessage);
  const autoTitle = session.title === "New session";
  if (autoTitle) session.title = deriveTitle(prompt);
  await emit({ type: "user-message", message: userMessage });
  await save();

  let finalText = "";
  let stoppedReason: StoppedReason = "max_steps";
  let aborted = false;
  let abortEmitted = false;

  async function abortRun(): Promise<void> {
    aborted = true;
    stoppedReason = "aborted";
    if (abortEmitted) return;
    abortEmitted = true;
    await emit({ type: "error", message: "Aborted" });
  }

  for (let step = 1; step <= maxSteps; step++) {
    if (options.signal?.aborted) {
      await abortRun();
      break;
    }
    if (
      compactThreshold > 0 &&
      estimateContextTokens(options.systemPrompt, session.messages, definitions) > compactThreshold
    ) {
      const summaryModel = options.compaction?.model ?? {
        provider: options.provider,
        model: providerModel,
      };
      const compaction = await compactSession(session, {
        provider: summaryModel.provider,
        model: summaryModel.model,
        keepTokens: effectiveKeepTokens(compactThreshold, compactKeepTokens),
        signal: options.signal,
      });
      if (options.signal?.aborted) {
        await abortRun();
        break;
      }
      if (compaction.compacted) {
        await save();
        await emit({
          type: "compaction",
          removedMessages: compaction.removedMessages,
          keptMessages: compaction.keptMessages,
          summary: compaction.summary ?? "",
        });
      }
    }
    await emit({ type: "step-start", step });

    let assistantContent = "";
    const toolCalls: ToolCall[] = [];
    let finishReason: string | undefined;
    let usage: Usage | undefined;

    try {
      const stream = options.provider.stream({
        model: providerModel,
        system: options.systemPrompt,
        messages: [...session.messages],
        tools: definitions,
        maxTokens: options.maxTokens,
        signal: options.signal,
      });
      for await (const event of stream) {
        throwIfAborted(options.signal);
        if (event.type === "text") {
          if (event.text.length > 0) {
            assistantContent += event.text;
            await emit({ type: "text-delta", text: event.text, step });
          }
        } else if (event.type === "tool_call") {
          const call: ToolCall = {
            id: event.call.id || `call_${step}_${toolCalls.length + 1}`,
            name: event.call.name,
            arguments: event.call.arguments || "{}",
          };
          toolCalls.push(call);
        } else if (event.type === "done") {
          finishReason = event.finishReason;
          usage = event.usage;
        }
      }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        await abortRun();
        break;
      }
      const message = errorMessage(error);
      await emit({ type: "error", message });
      throw error;
    }

    const assistantMessage: ChatMessage = {
      role: "assistant",
      content: assistantContent,
    };
    if (toolCalls.length > 0) assistantMessage.toolCalls = toolCalls;
    appendSessionMessage(session, assistantMessage);
    if (assistantContent.trim().length > 0) finalText = assistantContent;
    await save();
    await emit({ type: "assistant-message", message: assistantMessage, step });

    if (toolCalls.length === 0) {
      await emit({ type: "step-finish", step, finishReason, usage });
      stoppedReason = "completed";
      break;
    }

    for (const call of toolCalls) {
      if (options.signal?.aborted) {
        await abortRun();
        break;
      }
      const tool = toolMap.get(call.name);
      let args: Record<string, unknown> = {};
      let argumentError: string | undefined;
      try {
        args = parseToolArguments(call.arguments);
      } catch (error) {
        argumentError = errorMessage(error);
      }
      const summary =
        !argumentError && tool?.summarize
          ? tool.summarize(args)
          : argumentError
            ? "invalid arguments"
            : summarizeArgs(args);
      await emit({ type: "tool-call", call, summary, step });

      let result: ToolResult;
      if (argumentError) {
        result = {
          output: `Invalid arguments for tool "${call.name}": ${argumentError}`,
          isError: true,
        };
      } else if (!tool) {
        result = { output: `Unknown tool: ${call.name}`, isError: true };
      } else {
        const action = effectivePermission(options.permission, tool.definition.name, tool.permission, {
          autoApprove: options.autoApprove,
          planMode: options.planMode,
        });
        let allowed = action === "allow";
        let denialReason = "";
        if (action === "deny") {
          denialReason =
            options.planMode && (tool.permission === "edit" || tool.permission === "bash" || tool.permission === "mcp")
              ? `Plan mode is active; ${tool.definition.name} is blocked.`
              : `Denied by permission configuration for "${tool.definition.name}".`;
        } else if (action === "ask") {
          if (!options.askPermission) {
            denialReason =
              "Permission required but no interactive approver is available. Rerun with --auto to approve tool use.";
          } else {
            const request: PermissionRequest = {
              kind: tool.permission,
              tool: tool.definition.name,
              summary,
              args,
              sessionId: session.id,
            };
            try {
              allowed = await options.askPermission(request);
            } catch {
              allowed = false;
            }
            if (!allowed) denialReason = "Permission denied by user.";
          }
        }
        if (allowed) {
          try {
            result = await tool.execute(args, {
              cwd: session.cwd,
              sessionId: session.id,
              signal: options.signal,
              autoApprove: options.autoApprove,
              planMode: options.planMode,
              askPermission: options.askPermission,
            });
          } catch (error) {
            if (isAbortError(error) || options.signal?.aborted) {
              aborted = true;
              stoppedReason = "aborted";
              result = { output: "Aborted", isError: true };
            } else {
              result = { output: `Tool error: ${errorMessage(error)}`, isError: true };
            }
          }
        } else {
          await emit({
            type: "permission-denied",
            call,
            summary,
            step,
            reason: denialReason,
          });
          result = { output: `Permission denied: ${denialReason}`, isError: true };
        }
      }

      const toolMessage: ChatMessage = {
        role: "tool",
        toolName: call.name,
        toolCallId: call.id,
        content: result.output,
      };
      if (result.isError) toolMessage.isError = true;
      appendSessionMessage(session, toolMessage);
      await save();
      await emit({ type: "tool-result", call, result, step });
      if (aborted || options.signal?.aborted) {
        await abortRun();
        break;
      }
    }

    if (aborted) break;
    await emit({ type: "step-finish", step, finishReason, usage });
  }

  if (autoTitle && options.titleModel && !aborted && !options.signal?.aborted) {
    const generated = await generateSessionTitle({
      provider: options.titleModel.provider,
      model: options.titleModel.model,
      prompt,
      assistantText: finalText,
      signal: options.signal,
    });
    if (generated) session.title = generated;
  }
  await save();
  await emit({ type: "done", session, finalText, stoppedReason });
  return { session, finalText, stoppedReason };
}
