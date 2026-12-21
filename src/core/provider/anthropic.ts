import type {
  ChatMessage,
  Provider,
  ProviderStreamEvent,
  ProviderStreamRequest,
  Usage,
} from "../types.ts";
import { parseSSE } from "../sse.ts";
import { throwIfAborted } from "../abort.ts";
import { ProviderError, readErrorBody } from "./errors.ts";

export interface AnthropicProviderOptions {
  id: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

function parseArgumentsObject(raw: string): unknown {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

function mapMessages(messages: ChatMessage[]): Array<{ role: "user" | "assistant"; content: AnthropicBlock[] }> {
  const result: Array<{ role: "user" | "assistant"; content: AnthropicBlock[] }> = [];
  function push(role: "user" | "assistant", blocks: AnthropicBlock[]): void {
    if (blocks.length === 0) return;
    const last = result[result.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
    } else {
      result.push({ role, content: [...blocks] });
    }
  }

  for (const message of messages) {
    if (message.role === "user") {
      push("user", [{ type: "text", text: message.content || "(empty)" }]);
    } else if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (message.content.trim().length > 0) {
        blocks.push({ type: "text", text: message.content });
      }
      for (const call of message.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: parseArgumentsObject(call.arguments),
        });
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(empty)" });
      push("assistant", blocks);
    } else {
      push("user", [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId ?? "",
          content: message.content || "(no output)",
          is_error: Boolean(message.isError),
        },
      ]);
    }
  }
  return result;
}

interface AnthropicContentBlockStart {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

export class AnthropicProvider implements Provider {
  readonly id: string;
  private readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;

  constructor(options: AnthropicProviderOptions) {
    this.id = options.id;
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.headers = options.headers ?? {};
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent> {
    throwIfAborted(request.signal);
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: mapMessages(request.messages),
      stream: true,
    };
    if (request.system.trim().length > 0) body.system = request.system;
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-dangerous-direct-browser-access": "true",
      ...this.headers,
    };
    if (this.apiKey && !headers["x-api-key"]) headers["x-api-key"] = this.apiKey;

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      throwIfAborted(request.signal);
      throw new ProviderError(
        `Request to ${this.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new ProviderError(
        `${this.id} API error (${response.status})${detail ? `: ${detail}` : ""}`,
        response.status,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      yield* this.handleJsonResponse(response);
      return;
    }

    const toolBlocks = new Map<number, { id?: string; name?: string; initial: string; json: string }>();
    let finishReason: string | undefined;
    let usage: Usage | undefined;

    const flushToolBlock = async function* (
      index: number,
      map: Map<number, { id?: string; name?: string; initial: string; json: string }>,
    ): AsyncGenerator<ProviderStreamEvent> {
      const entry = map.get(index);
      if (!entry) return;
      map.delete(index);
      if (!entry.name) return;
      const args = entry.json.length > 0 ? entry.json : entry.initial || "{}";
      yield {
        type: "tool_call",
        call: {
          id: entry.id ?? `toolu_${index}`,
          name: entry.name,
          arguments: args,
        },
      };
    };

    for await (const sse of parseSSE(response, request.signal)) {
      throwIfAborted(request.signal);
      const raw = sse.data.trim();
      if (!raw) continue;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new ProviderError(`${this.id} returned an invalid stream event`);
      }
      const type = (payload.type as string | undefined) ?? sse.event;
      if (type === "error") {
        const err = payload.error as { message?: string } | undefined;
        throw new ProviderError(`${this.id} error: ${err?.message ?? "unknown error"}`);
      }
      if (type === "message_start") {
        const message = payload.message as { usage?: { input_tokens?: number; output_tokens?: number } } | undefined;
        if (message?.usage) {
          usage = {
            inputTokens: message.usage.input_tokens,
            outputTokens: message.usage.output_tokens,
          };
        }
      } else if (type === "content_block_start") {
        const index = Number(payload.index ?? 0);
        const block = payload.content_block as AnthropicContentBlockStart | undefined;
        if (block?.type === "tool_use") {
          const initial =
            block.input && typeof block.input === "object" && Object.keys(block.input as object).length > 0
              ? JSON.stringify(block.input)
              : "";
          toolBlocks.set(index, {
            id: block.id,
            name: block.name,
            initial,
            json: "",
          });
        } else if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          yield { type: "text", text: block.text };
        }
      } else if (type === "content_block_delta") {
        const index = Number(payload.index ?? 0);
        const delta = payload.delta as
          | { type?: string; text?: string; partial_json?: string }
          | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
          yield { type: "text", text: delta.text };
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const entry = toolBlocks.get(index);
          if (entry) entry.json += delta.partial_json;
        }
      } else if (type === "content_block_stop") {
        const index = Number(payload.index ?? 0);
        yield* flushToolBlock(index, toolBlocks);
      } else if (type === "message_delta") {
        const delta = payload.delta as { stop_reason?: string } | undefined;
        if (delta?.stop_reason) finishReason = delta.stop_reason;
        const deltaUsage = payload.usage as { output_tokens?: number } | undefined;
        if (deltaUsage) {
          usage = { ...usage, outputTokens: deltaUsage.output_tokens };
        }
      }
    }

    for (const index of [...toolBlocks.keys()].sort((a, b) => a - b)) {
      yield* flushToolBlock(index, toolBlocks);
    }

    const doneEvent: ProviderStreamEvent = {
      type: "done",
      finishReason: finishReason ?? "end_turn",
    };
    if (usage) doneEvent.usage = usage;
    yield doneEvent;
  }

  private async *handleJsonResponse(response: Response): AsyncIterable<ProviderStreamEvent> {
    let payload: {
      content?: AnthropicBlock[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      error?: { message?: string };
    };
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      throw new ProviderError(`${this.id} returned an invalid JSON response`);
    }
    if (payload.error) {
      throw new ProviderError(`${this.id} error: ${payload.error.message ?? "unknown error"}`);
    }
    for (const block of payload.content ?? []) {
      if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        yield { type: "text", text: block.text };
      } else if (block.type === "tool_use" && block.name) {
        yield {
          type: "tool_call",
          call: {
            id: block.id ?? `toolu_${block.name}`,
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        };
      }
    }
    const doneEvent: ProviderStreamEvent = {
      type: "done",
      finishReason: payload.stop_reason ?? "end_turn",
    };
    if (payload.usage) {
      doneEvent.usage = {
        inputTokens: payload.usage.input_tokens,
        outputTokens: payload.usage.output_tokens,
      };
    }
    yield doneEvent;
  }
}
