import type {
  ChatMessage,
  Provider,
  ProviderStreamEvent,
  ProviderStreamRequest,
  ToolCall,
  ToolDefinition,
  Usage,
} from "../types.ts";
import { parseSSE } from "../sse.ts";
import { throwIfAborted } from "../abort.ts";
import { ProviderError, readErrorBody } from "./errors.ts";

export interface OpenAIProviderOptions {
  id: string;
  baseURL: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

interface OpenAIToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | Array<{ type?: string; text?: string }>;
      tool_calls?: OpenAIToolCallDelta[];
    };
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string } | string;
}

function extractText(
  content: string | Array<{ text?: string; type?: string }> | null | undefined,
): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function mapMessages(system: string, messages: ChatMessage[]): unknown[] {
  const result: unknown[] = [];
  if (system.trim().length > 0) {
    result.push({ role: "system", content: system });
  }
  for (const message of messages) {
    if (message.role === "user") {
      result.push({ role: "user", content: message.content });
    } else if (message.role === "assistant") {
      if (message.toolCalls && message.toolCalls.length > 0) {
        result.push({
          role: "assistant",
          content: message.content.length > 0 ? message.content : null,
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          })),
        });
      } else {
        result.push({ role: "assistant", content: message.content });
      }
    } else {
      const toolMessage: Record<string, unknown> = {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content,
      };
      result.push(toolMessage);
    }
  }
  return result;
}

export class OpenAIProvider implements Provider {
  readonly id: string;
  private readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly headers: Record<string, string>;

  constructor(options: OpenAIProviderOptions) {
    this.id = options.id;
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.headers = options.headers ?? {};
  }

  async *stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent> {
    throwIfAborted(request.signal);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: mapMessages(request.system, request.messages),
      stream: true,
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.headers,
    };
    if (this.apiKey && !headers.authorization && !headers.Authorization) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/chat/completions`, {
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

    const toolCalls = new Map<number, { id?: string; name?: string; arguments: string }>();
    let finishReason: string | undefined;
    let usage: Usage | undefined;

    for await (const sse of parseSSE(response, request.signal)) {
      throwIfAborted(request.signal);
      const data = sse.data.trim();
      if (data === "" || data === "[DONE]") continue;
      let chunk: OpenAIChunk;
      try {
        chunk = JSON.parse(data) as OpenAIChunk;
      } catch {
        throw new ProviderError(`${this.id} returned an invalid stream chunk`);
      }
      if (chunk.error) {
        const message = typeof chunk.error === "string" ? chunk.error : chunk.error.message;
        throw new ProviderError(`${this.id} stream error: ${message ?? "unknown error"}`);
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? choice.message;
      if (delta) {
        const text = extractText(delta.content);
        if (text.length > 0) yield { type: "text", text };
        const deltaToolCalls = delta.tool_calls ?? [];
        for (const toolDelta of deltaToolCalls) {
          const index = toolDelta.index ?? 0;
          let entry = toolCalls.get(index);
          if (!entry) {
            entry = { arguments: "" };
            toolCalls.set(index, entry);
          }
          if (toolDelta.id) entry.id = toolDelta.id;
          if (toolDelta.function?.name && !entry.name) entry.name = toolDelta.function.name;
          if (toolDelta.function?.arguments) entry.arguments += toolDelta.function.arguments;
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    const completed = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]);
    for (const [index, entry] of completed) {
      if (!entry.name) continue;
      const call: ToolCall = {
        id: entry.id ?? `call_${index}`,
        name: entry.name,
        arguments: entry.arguments || "{}",
      };
      yield { type: "tool_call", call };
    }

    const doneEvent: ProviderStreamEvent = {
      type: "done",
      finishReason: finishReason ?? (completed.length > 0 ? "tool_calls" : "stop"),
    };
    if (usage) doneEvent.usage = usage;
    yield doneEvent;
  }

  private async *handleJsonResponse(response: Response): AsyncIterable<ProviderStreamEvent> {
    let payload: OpenAIChunk;
    try {
      payload = (await response.json()) as OpenAIChunk;
    } catch {
      throw new ProviderError(`${this.id} returned an invalid JSON response`);
    }
    if (payload.error) {
      const message = typeof payload.error === "string" ? payload.error : payload.error.message;
      throw new ProviderError(`${this.id} API error: ${message ?? "unknown error"}`);
    }
    const choice = payload.choices?.[0];
    const message = choice?.message;
    if (message) {
      const text = extractText(message.content);
      if (text.length > 0) yield { type: "text", text };
      const calls = message.tool_calls ?? [];
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        if (!call.function?.name) continue;
        yield {
          type: "tool_call",
          call: {
            id: call.id ?? `call_${i}`,
            name: call.function.name,
            arguments: call.function.arguments || "{}",
          },
        };
      }
    }
    const doneEvent: ProviderStreamEvent = {
      type: "done",
      finishReason: choice?.finish_reason ?? "stop",
    };
    if (payload.usage) {
      doneEvent.usage = {
        inputTokens: payload.usage.prompt_tokens,
        outputTokens: payload.usage.completion_tokens,
      };
    }
    yield doneEvent;
  }
}
