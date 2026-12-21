import type {
  ChatMessage,
  PermissionConfig,
  Provider,
  Tool,
  ToolDefinition,
  ToolResult,
} from "../types.ts";
import type { ToolRegistry } from "./registry.ts";
import { runAgent, type AgentCompactionOptions } from "../agent.ts";
import { createSession } from "../session.ts";
import { requireString } from "./args.ts";

const DEFAULT_SUBAGENT_MAX_STEPS = 16;
const DEFAULT_SUBAGENT_MAX_OUTPUT_CHARS = 40_000;

export const SUBAGENT_TOOL_DEFINITION: ToolDefinition = {
  name: "task",
  description:
    "Delegate a self-contained task to a subagent with its own fresh context and the same workspace tools. " +
    "Provide a complete, specific prompt with all context the subagent needs; it returns a concise final report. " +
    "Useful for focused research, exploration, or independent subtasks. Subagents cannot ask follow-up questions " +
    "and inherit the parent's permissions and plan mode.",
  parameters: {
    type: "object",
    properties: {
      description: {
        type: "string",
        description: "Short label (3-8 words) describing the delegated task.",
      },
      prompt: {
        type: "string",
        description: "Complete instructions and context for the subagent to finish the task on its own.",
      },
    },
    required: ["description", "prompt"],
  },
};

export interface SubagentToolOptions {
  provider: Provider;
  model: string;
  systemPrompt: string;
  tools: Tool[] | ToolRegistry | (() => Tool[]);
  permission?: PermissionConfig;
  maxTokens?: number;
  maxSteps?: number;
  maxOutputChars?: number;
  compaction?: AgentCompactionOptions;
}

function childTools(source: SubagentToolOptions["tools"]): Tool[] {
  const all = typeof source === "function" ? source() : Array.isArray(source) ? source : source.list();
  // Never expose the delegation tool itself to subagents (no recursive spawning).
  return all.filter((tool) => tool.definition.name !== "task");
}

function countToolCalls(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
      total += message.toolCalls.length;
    }
  }
  return total;
}

/**
 * A `task` tool that runs a nested agent loop in a fresh, unsaved session.
 * The child inherits the provider, model, tools (minus `task`), permission
 * policy, plan mode, auto-approve, approver, and abort signal of the parent.
 */
export function createSubagentTool(options: SubagentToolOptions): Tool {
  const maxSteps = Math.max(1, options.maxSteps ?? DEFAULT_SUBAGENT_MAX_STEPS);
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_SUBAGENT_MAX_OUTPUT_CHARS;

  return {
    definition: SUBAGENT_TOOL_DEFINITION,
    permission: "task",
    summarize: (args) => {
      const description = typeof args.description === "string" ? args.description.trim() : "";
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      const label = description || prompt || "subagent";
      return label.length > 90 ? `${label.slice(0, 87)}...` : label;
    },
    async execute(args, context) {
      const description = requireString(args, "description").trim();
      const prompt = requireString(args, "prompt").trim();
      if (!description) throw new Error('Argument "description" must not be empty');
      if (!prompt) throw new Error('Argument "prompt" must not be empty');

      const child = createSession({
        cwd: context.cwd,
        model: options.model,
        title: description.length > 60 ? `${description.slice(0, 57)}...` : description,
      });
      const childPrompt = [
        options.systemPrompt,
        "",
        "## Subagent",
        `You are running as a focused subagent (task: ${description}). Work autonomously from the prompt you were given`,
        "and finish with a concise report of what you found or changed. Do not ask follow-up questions.",
        "The task tool is not available to you, so do not try to delegate further.",
      ].join("\n");

      const result = await runAgent(
        {
          provider: options.provider,
          model: options.model,
          systemPrompt: childPrompt,
          tools: childTools(options.tools),
          session: child,
          maxSteps,
          maxTokens: options.maxTokens,
          permission: options.permission,
          autoApprove: context.autoApprove,
          planMode: context.planMode,
          askPermission: context.askPermission,
          compaction: options.compaction,
          signal: context.signal,
        },
        prompt,
      );

      if (result.stoppedReason === "aborted") {
        return { output: "Subagent aborted.", isError: true };
      }

      const toolCalls = countToolCalls(child.messages);
      const callsLabel = `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`;
      let text = result.finalText.trim();
      if (!text) text = "(the subagent finished without a final response)";
      const header =
        result.stoppedReason === "max_steps"
          ? `Subagent stopped after reaching its step limit (${callsLabel}). Partial result:`
          : `Subagent completed (${callsLabel}).`;
      let output = `${header}\n\n${text}`;
      if (output.length > maxOutputChars) {
        output = `${output.slice(0, maxOutputChars)}\n... [subagent output truncated]`;
      }
      const toolResult: ToolResult = { output };
      if (result.stoppedReason !== "completed") toolResult.isError = true;
      return toolResult;
    },
  };
}
