import type { ChatMessage, Session, SessionSummary } from "./types.ts";

function randomHex(bytes: number): string {
  const array = new Uint8Array(bytes);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(array);
  } else {
    for (let i = 0; i < bytes; i++) array[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(array, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newSessionId(): string {
  return `ses_${randomHex(8)}`;
}

export function deriveTitle(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (!collapsed) return "New session";
  return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
}

export function createSession(input: {
  cwd?: string;
  model?: string;
  provider?: string;
  title?: string;
  id?: string;
} = {}): Session {
  const now = new Date().toISOString();
  const session: Session = {
    id: input.id ?? newSessionId(),
    title: input.title ?? "New session",
    cwd: input.cwd ?? "/",
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  if (input.model) {
    session.model = input.model;
    const slash = input.model.indexOf("/");
    if (slash > 0) session.provider = input.model.slice(0, slash);
  }
  if (input.provider) session.provider = input.provider;
  return session;
}

export function appendSessionMessage(session: Session, message: ChatMessage): void {
  session.messages.push(message);
  session.updatedAt = new Date().toISOString();
}

export function summarizeSession(session: Session): SessionSummary {
  const summary: SessionSummary = {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
  if (session.model) summary.model = session.model;
  if (session.provider) summary.provider = session.provider;
  return summary;
}

/**
 * Case-insensitive search over a session's metadata and messages.
 * Whitespace-separated terms must all appear somewhere in the session; an empty query matches.
 */
export function sessionMatchesQuery(session: Session, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 0);
  if (terms.length === 0) return true;
  const parts: string[] = [session.id, session.title, session.cwd, session.model ?? "", session.provider ?? ""];
  for (const message of session.messages) {
    parts.push(message.content);
    if (message.toolName) parts.push(message.toolName);
    for (const call of message.toolCalls ?? []) {
      parts.push(call.name, call.arguments);
    }
  }
  const haystack = parts.join("\n").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}
