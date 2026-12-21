import type { ChatMessage, Provider, ProviderStreamRequest, Session, ToolDefinition } from "./types.ts";

/** Estimated prompt tokens above which automatic compaction runs. */
export const DEFAULT_COMPACT_THRESHOLD = 50_000;
/** Estimated tokens of recent conversation kept verbatim after a compaction. */
export const DEFAULT_COMPACT_KEEP_TOKENS = 4_000;
export const COMPACTION_PREFIX = "[Conversation summary]\n";

const DEFAULT_SUMMARY_TIMEOUT_MS = 30_000;
const MAX_SUMMARY_LENGTH = 12_000;
const MAX_TRANSCRIPT_MESSAGE_CHARS = 4_000;
const MAX_TRANSCRIPT_CHARS = 80_000;

const SUMMARY_SYSTEM_PROMPT =
  "You maintain a compact running summary of a coding-agent conversation so the agent can continue " +
  "work in a fresh context. Preserve the user's goals and constraints, decisions made, files read or " +
  "changed (with paths), commands and tests run and their outcomes, important errors, and pending tasks. " +
  "Write plain text with short sections or bullets. Do not invent details and do not include a preamble.";

export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: ChatMessage): number {
  let total = 4 + estimateTokens(message.content);
  for (const call of message.toolCalls ?? []) {
    total += 4 + estimateTokens(call.name) + estimateTokens(call.arguments);
  }
  return total;
}

export function estimateConversationTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/** Rough prompt-size estimate including the system prompt, conversation, and tool schemas. */
export function estimateContextTokens(
  systemPrompt: string,
  messages: ChatMessage[],
  tools: ToolDefinition[] = [],
): number {
  let total = 16 + estimateTokens(systemPrompt) + estimateConversationTokens(messages);
  for (const tool of tools) {
    let schema = "";
    try {
      schema = JSON.stringify(tool.parameters);
    } catch {
      schema = "";
    }
    total += 8 + estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(schema);
  }
  return total;
}

export function isCompactionSummary(message: ChatMessage): boolean {
  return message.role === "user" && message.content.startsWith(COMPACTION_PREFIX);
}

/** Clamp the configured keep budget so a low threshold can still trigger compaction. */
export function effectiveKeepTokens(threshold: number, keepTokens?: number): number {
  const requested = keepTokens ?? DEFAULT_COMPACT_KEEP_TOKENS;
  const cap = Math.max(1, Math.floor(threshold / 2));
  return Math.max(1, Math.min(requested, cap));
}

export interface CompactionPlan {
  prefix: ChatMessage[];
  keep: ChatMessage[];
}

/**
 * Split history into older messages to summarize and recent whole user turns to keep.
 * The latest user turn is always kept verbatim; earlier whole turns are kept while they
 * fit within the recent-token budget. Synthetic summaries are never treated as turn boundaries.
 * With `force`, the oldest real user turn is always summarized (manual compaction) even when
 * every turn would fit within the budget.
 */
export function planCompaction(
  messages: ChatMessage[],
  keepTokens: number = DEFAULT_COMPACT_KEEP_TOKENS,
  force = false,
): CompactionPlan | null {
  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "user" && !isCompactionSummary(message)) userIndices.push(i);
  }
  if (userIndices.length < 2) return null;

  let boundary = userIndices[userIndices.length - 1]!;
  let keptTokens = estimateConversationTokens(messages.slice(boundary));
  for (let k = userIndices.length - 2; k >= 0; k--) {
    if (keptTokens >= keepTokens) break;
    const candidate = userIndices[k]!;
    if (force && candidate === userIndices[0]) break;
    const turnTokens = estimateConversationTokens(messages.slice(candidate, boundary));
    if (keptTokens + turnTokens > keepTokens) break;
    boundary = candidate;
    keptTokens += turnTokens;
  }
  if (boundary <= 0) return null;

  const prefix = messages.slice(0, boundary);
  // A lone old summary has no new information to fold in; wait for more turns.
  if (!prefix.some((message) => !isCompactionSummary(message))) return null;
  return { prefix, keep: messages.slice(boundary) };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 15))}... [truncated]`;
}

function formatMessageForSummary(message: ChatMessage): string {
  if (message.role === "user") {
    if (isCompactionSummary(message)) {
      return `Previous summary:\n${message.content.slice(COMPACTION_PREFIX.length)}`;
    }
    return `User:\n${truncateText(message.content, MAX_TRANSCRIPT_MESSAGE_CHARS)}`;
  }
  if (message.role === "assistant") {
    const parts: string[] = [];
    if (message.content.trim().length > 0) {
      parts.push(`Assistant:\n${truncateText(message.content, MAX_TRANSCRIPT_MESSAGE_CHARS)}`);
    }
    if (message.toolCalls && message.toolCalls.length > 0) {
      const calls = message.toolCalls
        .map((call) => `${call.name}(${truncateText(call.arguments, 1000)})`)
        .join("\n");
      parts.push(`Assistant tool calls:\n${calls}`);
    }
    return parts.join("\n");
  }
  const name = message.toolName ?? "tool";
  const status = message.isError ? ", error" : "";
  return `Tool result (${name}${status}):\n${truncateText(message.content, MAX_TRANSCRIPT_MESSAGE_CHARS)}`;
}

function buildTranscript(messages: ChatMessage[]): string {
  const parts = messages
    .map((message) => formatMessageForSummary(message).trim())
    .filter((part) => part.length > 0);
  let transcript = parts.join("\n\n");
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    const head = transcript.slice(0, 20_000);
    const tail = transcript.slice(transcript.length - 60_000);
    transcript = `${head}\n\n[... middle of transcript omitted ...]\n\n${tail}`;
  }
  return transcript;
}

export interface CompactionSummaryOptions {
  provider: Provider;
  model: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Ask a model for a concise summary of the supplied older messages.
 * Never throws: returns null on empty output, errors, abort, or timeout.
 */
export async function generateCompactionSummary(
  options: CompactionSummaryOptions,
): Promise<string | null> {
  if (options.signal?.aborted) return null;
  const transcript = buildTranscript(options.messages);
  if (!transcript.trim()) return null;

  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);

  const request: ProviderStreamRequest = {
    model: options.model,
    system: SUMMARY_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content:
          "Summarize this earlier conversation history for continuing the work later. " +
          "If a previous summary is present, fold it into an updated summary.\n\n" +
          transcript,
      },
    ],
    tools: [],
    maxTokens: 1200,
    signal: controller.signal,
  };

  try {
    let raw = "";
    for await (const event of options.provider.stream(request)) {
      if (event.type === "text") raw += event.text;
      if (raw.length >= MAX_SUMMARY_LENGTH) break;
    }
    const summary = raw.trim();
    if (!summary) return null;
    return summary.length > MAX_SUMMARY_LENGTH
      ? `${summary.slice(0, MAX_SUMMARY_LENGTH - 3)}...`
      : summary;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface CompactSessionOptions {
  provider: Provider;
  model: string;
  keepTokens?: number;
  /** For manual compaction: always summarize the oldest turn even if everything fits the keep budget. */
  force?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CompactionResult {
  compacted: boolean;
  removedMessages: number;
  keptMessages: number;
  summary?: string;
}

/**
 * Replace older whole turns in `session.messages` with a single synthetic user message
 * containing a model-generated summary. Leaves the session untouched on failure or when
 * there is nothing eligible to compact.
 */
export async function compactSession(
  session: Session,
  options: CompactSessionOptions,
): Promise<CompactionResult> {
  const plan = planCompaction(session.messages, options.keepTokens, options.force);
  if (!plan) {
    return { compacted: false, removedMessages: 0, keptMessages: session.messages.length };
  }
  const summary = await generateCompactionSummary({
    provider: options.provider,
    model: options.model,
    messages: plan.prefix,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  if (!summary) {
    return { compacted: false, removedMessages: 0, keptMessages: session.messages.length };
  }
  session.messages = [
    { role: "user", content: `${COMPACTION_PREFIX}${summary}` },
    ...plan.keep,
  ];
  session.updatedAt = new Date().toISOString();
  return {
    compacted: true,
    removedMessages: plan.prefix.length,
    keptMessages: plan.keep.length,
    summary,
  };
}
