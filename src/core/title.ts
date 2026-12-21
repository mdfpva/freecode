import type { Provider, ProviderStreamRequest } from "./types.ts";

const TITLE_SYSTEM_PROMPT =
  "You write concise session titles for a coding assistant. " +
  "Reply with only a short title of at most 6 words. No quotes, no markdown, no trailing punctuation.";

const MAX_TITLE_LENGTH = 60;
const DEFAULT_TITLE_TIMEOUT_MS = 10_000;

export interface SessionTitleOptions {
  provider: Provider;
  model: string;
  prompt: string;
  assistantText?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Normalize model output (or any label) into a single-line session title. */
export function cleanSessionTitle(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  let title = line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*•]\s+/, "")
    .replace(/^title\s*:\s*/i, "")
    .trim();
  title = title.replace(/^["'`“”‘’*_~]+|["'`“”‘’*_~]+$/g, "").trim();
  title = title.replace(/\s+/g, " ").replace(/[\s.,;:!?]+$/, "").trim();
  if (!title) return null;
  return title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 3)}...` : title;
}

/**
 * Ask a (usually small) model for a concise title for a conversation's first exchange.
 * Never throws: returns null on empty output, errors, abort, or timeout so callers can keep
 * the existing title.
 */
export async function generateSessionTitle(options: SessionTitleOptions): Promise<string | null> {
  if (options.signal?.aborted) return null;
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS);

  const prompt = options.prompt.trim();
  const reply = (options.assistantText ?? "").trim();
  const userContent = [
    "User request:",
    prompt.length > 2000 ? `${prompt.slice(0, 2000)}...` : prompt,
    "",
    "Assistant reply:",
    reply.length > 1000 ? `${reply.slice(0, 1000)}...` : reply || "(no reply)",
  ].join("\n");

  const request: ProviderStreamRequest = {
    model: options.model,
    system: TITLE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userContent }],
    tools: [],
    maxTokens: 64,
    signal: controller.signal,
  };

  try {
    let raw = "";
    for await (const event of options.provider.stream(request)) {
      if (event.type === "text") raw += event.text;
      if (raw.length > 2000) break;
    }
    return cleanSessionTitle(raw);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
