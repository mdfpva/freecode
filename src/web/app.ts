import type {
  AgentEvent,
  ChatMessage,
  PermissionRequest,
  Session,
  SessionSummary,
  ToolCall,
  ToolResult,
} from "../core/types.ts";
import { createSession } from "../core/session.ts";
import { normalizeLogicalPath } from "../core/path.ts";
import type { MemoryWorkspaceFs } from "../core/virtual-fs.ts";
import { NAME, VERSION } from "../version.ts";
import {
  BrowserSessionStore,
  loadBrowserWorkspace,
  persistBrowserWorkspace,
} from "./browser-store.ts";
import {
  WEB_PROVIDER_CHOICES,
  getProviderChoice,
  loadSettings,
  localModelRef,
  saveSettings,
  validateLocalSettings,
  type WebProviderChoice,
  type WebSettings,
} from "./settings.ts";
import {
  BROWSER_WORKSPACE_CWD,
  compactLocalSession,
  discoverLocalModels,
  runLocalAgent,
} from "./local-agent.ts";
import type { DiscoveredModel } from "../core/model-catalog.ts";
import { formatDiscoveredModel } from "../core/model-catalog.ts";
import { COMPACTION_PREFIX, isCompactionSummary } from "../core/compaction.ts";
import { maskSecret } from "../core/accounts.ts";
import {
  applyWebLoginDraft,
  handleOpenRouterCallback,
  startOpenRouterWebLogin,
} from "./oauth.ts";
import * as remote from "./remote.ts";
import { safeStorage } from "./storage.ts";

/* -------------------------------------------------------------------------- */
/* DOM references & state                                                     */
/* -------------------------------------------------------------------------- */

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const appEl = byId<HTMLDivElement>("app");
const messagesEl = byId<HTMLDivElement>("messages");
const sessionListEl = byId<HTMLDivElement>("session-list");
const sessionSearchInput = byId<HTMLInputElement>("session-search");
const storageNoteEl = byId<HTMLSpanElement>("storage-note");
const modeChipEl = byId<HTMLSpanElement>("mode-chip");
const modelTextEl = byId<HTMLSpanElement>("model-chip-text");
const btnMenu = byId<HTMLButtonElement>("btn-menu");
const btnModel = byId<HTMLButtonElement>("btn-model");
const btnNewSession = byId<HTMLButtonElement>("btn-new-session");
const btnFiles = byId<HTMLButtonElement>("btn-files");
const btnSettings = byId<HTMLButtonElement>("btn-settings");
const btnInstall = byId<HTMLButtonElement>("btn-install");
const backdropEl = byId<HTMLDivElement>("backdrop");
const permissionSlot = byId<HTMLDivElement>("permission-slot");
const chipAuto = byId<HTMLButtonElement>("chip-auto");
const chipPlan = byId<HTMLButtonElement>("chip-plan");
const btnCompact = byId<HTMLButtonElement>("btn-compact");
const composerEl = byId<HTMLFormElement>("composer");
const promptEl = byId<HTMLTextAreaElement>("prompt");
const btnSend = byId<HTMLButtonElement>("btn-send");
const btnStop = byId<HTMLButtonElement>("btn-stop");
const composerHintEl = byId<HTMLDivElement>("composer-hint");
const toastEl = byId<HTMLDivElement>("toast");

const filesPanelEl = byId<HTMLElement>("files-panel");
const btnCloseFiles = byId<HTMLButtonElement>("btn-close-files");
const btnNewFile = byId<HTMLButtonElement>("btn-new-file");
const filesListEl = byId<HTMLDivElement>("files-list");
const fileEditorEl = byId<HTMLDivElement>("file-editor");
const fileNameInput = byId<HTMLInputElement>("file-name");
const fileContentInput = byId<HTMLTextAreaElement>("file-content");
const btnSaveFile = byId<HTMLButtonElement>("btn-save-file");
const btnDeleteFile = byId<HTMLButtonElement>("btn-delete-file");
const btnCloseEditor = byId<HTMLButtonElement>("btn-close-editor");

const settingsDialog = byId<HTMLDialogElement>("settings-dialog");
const settingsForm = byId<HTMLFormElement>("settings-form");
const settingsErrorEl = byId<HTMLDivElement>("settings-error");
const settingsLocalSection = byId<HTMLDivElement>("settings-local");
const settingsRemoteSection = byId<HTMLDivElement>("settings-remote");
const providerSelect = byId<HTMLSelectElement>("set-provider");
const modelInput = byId<HTMLInputElement>("set-model");
const smallModelInput = byId<HTMLInputElement>("set-smallmodel");
const modelDatalist = byId<HTMLDataListElement>("model-options");
const btnFetchModels = byId<HTMLButtonElement>("btn-fetch-models");
const modelsFreeOnlyInput = byId<HTMLInputElement>("models-free-only");
const modelFilterInput = byId<HTMLInputElement>("model-filter");
const modelPickerSelect = byId<HTMLSelectElement>("model-picker");
const modelCatalogStatusEl = byId<HTMLSpanElement>("model-catalog-status");
const baseURLInput = byId<HTMLInputElement>("set-baseurl");
const apiKeyInput = byId<HTMLInputElement>("set-apikey");
const extraKeysInput = byId<HTMLTextAreaElement>("set-extra-keys");
const btnOpenRouterLogin = byId<HTMLButtonElement>("btn-openrouter-login");
const openRouterLoginRow = byId<HTMLDivElement>("openrouter-login-row");
const openRouterLoginStatusEl = byId<HTMLSpanElement>("openrouter-login-status");
const providerNoteEl = byId<HTMLParagraphElement>("provider-note");
const baseurlHintEl = byId<HTMLSpanElement>("baseurl-hint");
const apikeyLabelEl = byId<HTMLSpanElement>("apikey-label");
const serverURLInput = byId<HTMLInputElement>("set-serverurl");
const tokenInput = byId<HTMLInputElement>("set-token");
const remoteModelSelect = byId<HTMLSelectElement>("set-remotemodel");
const btnRefreshRemoteModels = byId<HTMLButtonElement>("btn-refresh-remote-models");
const remoteModelsFreeInput = byId<HTMLInputElement>("remote-models-free");
const remoteModelsStatusEl = byId<HTMLSpanElement>("remote-models-status");
const remoteCwdInput = byId<HTMLInputElement>("set-remote-cwd");
const btnConnect = byId<HTMLButtonElement>("btn-connect");
const remoteStatusEl = byId<HTMLDivElement>("remote-status");
const btnClearData = byId<HTMLButtonElement>("btn-clear-data");
const btnCancelSettings = byId<HTMLButtonElement>("btn-cancel-settings");
const modeRadios = Array.from(
  document.querySelectorAll<HTMLInputElement>('input[name="settings-mode"]'),
);

const store = new BrowserSessionStore();

let settings: WebSettings;
let workspace: MemoryWorkspaceFs;
let session: Session;
let summaries: SessionSummary[] = [];
let sessionPersisted = false;
let running = false;
let activeController: AbortController | null = null;
let activeRunPromise: Promise<void> | null = null;
let remoteInfo: remote.RemoteInfo | null = null;
let remoteError: string | null = null;
let toastTimer: number | undefined;
let editingFile: string | null = null;
let pendingPermission: { resolve: (allow: boolean) => void } | null = null;
let replayToolCards = new Map<string, ToolCardElements>();
let liveToolCards = new Map<string, ToolCardElements>();
let sessionQuery = "";
let sessionSearchTimer: number | undefined;
let sessionRefreshSeq = 0;
let deferredInstallPrompt: { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> } | null =
  null;
let localCatalogModels: DiscoveredModel[] = [];
let localCatalogSeq = 0;
let remoteCatalogModels: remote.RemoteModel[] | null = null;
let remoteCatalogInfo: remote.RemoteInfo | null = null;
let remoteCatalogWarnings: string[] = [];
let remoteCatalogSeq = 0;

const CATALOG_HINT =
  "Fetch the live catalog for the selected provider. OpenRouter's public catalog works even before you paste a key; tick Free only to find :free models.";

interface ToolCardElements {
  root: HTMLDetailsElement;
  status: HTMLSpanElement;
  output: HTMLPreElement;
  summary: HTMLSpanElement;
}

type ToolStatus = "ok" | "error" | "denied";

const SETTINGS_KEY = "freecode.settings.v1";
const OPENROUTER_LOGIN_HINT =
  "Opens OpenRouter in this browser and stores the created key here.";

/* -------------------------------------------------------------------------- */
/* Small utilities                                                            */
/* -------------------------------------------------------------------------- */

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortLike(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function toast(message: string, kind: "info" | "error" | "success" = "info"): void {
  toastEl.textContent = message;
  toastEl.className = `toast ${kind}`;
  toastEl.hidden = false;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, kind === "error" ? 6000 : 3200);
}

function formatRelativeTime(isoDate: string): string {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return "";
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toISOString().slice(0, 10);
}

function isMobileDrawerMode(): boolean {
  return window.matchMedia("(max-width: 859px)").matches;
}

function isFilesDrawerMode(): boolean {
  return window.matchMedia("(max-width: 1179px)").matches;
}

function updateBackdrop(): void {
  const open =
    (isMobileDrawerMode() && document.body.classList.contains("sidebar-open")) ||
    (isFilesDrawerMode() && document.body.classList.contains("files-open"));
  backdropEl.hidden = !open;
}

function closeDrawers(): void {
  document.body.classList.remove("sidebar-open", "files-open");
  updateBackdrop();
}

/* -------------------------------------------------------------------------- */
/* Markdown rendering (DOM-based, no HTML injection)                          */
/* -------------------------------------------------------------------------- */

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\((?:https?:\/\/)[^)\s]+\))/g;

const WORD_CHAR = /[A-Za-z0-9]/;

function isEmphasisToken(text: string, match: RegExpExecArray): boolean {
  const token = match[0];
  if (token.startsWith("`") || token.startsWith("[")) return true;
  const fence = token.startsWith("**") || token.startsWith("__") ? 2 : 1;
  const inner = token.slice(fence, -fence);
  if (inner.length === 0 || /^\s/.test(inner) || /\s$/.test(inner)) return false;
  // Underscore emphasis is not allowed inside words (snake_case identifiers stay literal).
  if (token[0] === "_") {
    const before = match.index > 0 ? text[match.index - 1]! : "";
    const after = text[match.index + token.length] ?? "";
    if (WORD_CHAR.test(before) || WORD_CHAR.test(after)) return false;
  }
  return true;
}

function appendInline(parent: HTMLElement, text: string): void {
  let lastIndex = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    const token = match[0];
    if (!isEmphasisToken(text, match)) {
      // Not emphasis (for example "foo_bar_baz" or "2 * 3 * 4"): keep the text literal.
      const end = match.index + token.length;
      if (end > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, end)));
        lastIndex = end;
      }
      continue;
    }
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    if (token.startsWith("`")) {
      parent.appendChild(el("code", "inline-code", token.slice(1, -1)));
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const strong = el("strong");
      appendInline(strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(((?:https?:\/\/)[^)\s]+)\)$/.exec(token);
      if (link) {
        const anchor = el("a", undefined, link[1]);
        anchor.href = link[2]!;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        parent.appendChild(anchor);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else {
      const emNode = el("em");
      appendInline(emNode, token.slice(1, -1));
      parent.appendChild(emNode);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function copyText(text: string): void {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text: string): void {
  try {
    const area = el("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  } catch {
    // Clipboard not available; ignore.
  }
}

function buildCodeBlock(code: string, language: string): HTMLElement {
  const wrapper = el("div", "code-block");
  const head = el("div", "code-head");
  head.appendChild(el("span", "code-lang", language || "text"));
  const copyBtn = el("button", "copy-btn", "Copy");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => {
    copyText(code);
    copyBtn.textContent = "Copied";
    window.setTimeout(() => {
      copyBtn.textContent = "Copy";
    }, 1200);
  });
  head.appendChild(copyBtn);
  const pre = el("pre");
  const codeEl = el("code", undefined, code);
  pre.appendChild(codeEl);
  wrapper.append(head, pre);
  return wrapper;
}

function renderTextBlocks(container: HTMLElement, text: string): void {
  const lines = text.split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();

    if (trimmed === "") {
      index++;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(heading[1]!.length + 2, 6);
      const node = el(`h${level}` as "h3");
      appendInline(node, heading[2]!.replace(/\s+#+\s*$/, ""));
      container.appendChild(node);
      index++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      container.appendChild(el("hr"));
      index++;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quote = el("blockquote");
      const parts: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index]!.trim())) {
        parts.push(lines[index]!.trim().replace(/^>\s?/, ""));
        index++;
      }
      const p = el("p");
      parts.forEach((part, i) => {
        if (i > 0) p.appendChild(el("br"));
        appendInline(p, part);
      });
      quote.appendChild(p);
      container.appendChild(quote);
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const list = el("ul");
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index]!)) {
        const item = el("li");
        appendInline(item, lines[index]!.replace(/^\s*[-*+]\s+/, ""));
        list.appendChild(item);
        index++;
      }
      container.appendChild(list);
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const list = el("ol");
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index]!)) {
        const item = el("li");
        appendInline(item, lines[index]!.replace(/^\s*\d+[.)]\s+/, ""));
        list.appendChild(item);
        index++;
      }
      container.appendChild(list);
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const current = lines[index]!;
      const currentTrimmed = current.trim();
      if (
        currentTrimmed === "" ||
        /^#{1,6}\s+/.test(currentTrimmed) ||
        /^[-*+]\s+/.test(currentTrimmed) ||
        /^\d+[.)]\s+/.test(currentTrimmed) ||
        /^>\s?/.test(currentTrimmed) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(currentTrimmed)
      ) {
        break;
      }
      paragraphLines.push(current);
      index++;
    }
    if (paragraphLines.length > 0) {
      const paragraph = el("p");
      paragraphLines.forEach((part, i) => {
        if (i > 0) paragraph.appendChild(el("br"));
        appendInline(paragraph, part);
      });
      container.appendChild(paragraph);
    } else {
      index++;
    }
  }
}

function renderMarkdownInto(container: HTMLElement, source: string): void {
  container.textContent = "";
  let position = 0;
  while (position < source.length) {
    const open = source.indexOf("```", position);
    if (open === -1) {
      renderTextBlocks(container, source.slice(position));
      break;
    }
    if (open > position) {
      renderTextBlocks(container, source.slice(position, open));
    }
    const lineEnd = source.indexOf("\n", open);
    if (lineEnd === -1) break;
    const language = source.slice(open + 3, lineEnd).trim();
    const close = source.indexOf("\n```", lineEnd);
    if (close === -1) {
      // Streaming an unterminated code fence: render what we have so far.
      container.appendChild(buildCodeBlock(source.slice(lineEnd + 1), language));
      break;
    }
    container.appendChild(buildCodeBlock(source.slice(lineEnd + 1, close), language));
    const afterClose = source.indexOf("\n", close + 1);
    position = afterClose === -1 ? source.length : afterClose + 1;
  }
}

/* -------------------------------------------------------------------------- */
/* Scrolling                                                                  */
/* -------------------------------------------------------------------------- */

function isNearBottom(): boolean {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
}

function scrollToBottom(): void {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function withAutoScroll(fn: () => void): void {
  const stick = isNearBottom();
  fn();
  if (stick) scrollToBottom();
}

/* -------------------------------------------------------------------------- */
/* Chat rendering                                                             */
/* -------------------------------------------------------------------------- */

function appendUserBubble(text: string): void {
  withAutoScroll(() => {
    const row = el("div", "msg user");
    const bubble = el("div", "bubble");
    const p = el("p", "user-text");
    p.textContent = text;
    bubble.appendChild(p);
    row.appendChild(bubble);
    messagesEl.appendChild(row);
  });
}

function appendCompactionSummary(content: string): void {
  withAutoScroll(() => {
    const row = el("div", "msg compact-summary");
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Conversation summary (earlier messages compacted)";
    const body = el("div", "md");
    renderMarkdownInto(body, content.startsWith(COMPACTION_PREFIX) ? content.slice(COMPACTION_PREFIX.length) : content);
    details.append(summary, body);
    row.appendChild(details);
    messagesEl.appendChild(row);
  });
}

function createAssistantShell(): { root: HTMLDivElement; md: HTMLDivElement; tools: HTMLDivElement } {
  const row = el("div", "msg assistant");
  const avatar = el("div", "avatar", "FC");
  avatar.setAttribute("aria-hidden", "true");
  const bubble = el("div", "bubble");
  const md = el("div", "md");
  const tools = el("div", "tool-list");
  bubble.append(md, tools);
  row.append(avatar, bubble);
  return { root: row, md, tools };
}

function createToolCard(
  call: ToolCall,
  summary: string,
  map: Map<string, ToolCardElements>,
): ToolCardElements {
  const root = el("details", "tool-card running");
  const summaryEl = el("summary");
  const dot = el("span", "tool-dot");
  dot.setAttribute("aria-hidden", "true");
  const nameEl = el("span", "tool-name", call.name);
  const summaryText = el("span", "tool-summary", summary);
  const status = el("span", "tool-status", "running");
  summaryEl.append(dot, nameEl, summaryText, status);
  const output = el("pre", "tool-output");
  output.hidden = true;
  root.append(summaryEl, output);
  map.set(call.id, { root, status, output, summary: summaryText });
  return { root, status, output, summary: summaryText };
}

function applyToolResult(card: ToolCardElements, result: ToolResult, status: ToolStatus): void {
  card.root.classList.remove("running");
  card.root.classList.add(status);
  card.status.textContent = status === "ok" ? "done" : status === "denied" ? "denied" : "error";
  card.output.hidden = false;
  card.output.textContent = result.output.length > 0 ? result.output : "(no output)";
}

interface AssistantBubble {
  root: HTMLDivElement;
  appendText(delta: string): void;
  finalize(text: string): void;
  addToolCall(call: ToolCall, summary: string): void;
  setToolResult(call: ToolCall, result: ToolResult, status: ToolStatus): void;
  showError(message: string): void;
  note(message: string): void;
  finish(): void;
}

function createAssistantBubble(cardMap: Map<string, ToolCardElements>): AssistantBubble {
  const { root, md, tools } = createAssistantShell();
  root.classList.add("streaming");
  messagesEl.appendChild(root);
  let text = "";
  let frame: number | null = null;
  let finished = false;

  function renderNow(): void {
    frame = null;
    if (finished) return;
    withAutoScroll(() => {
      md.hidden = text.length === 0;
      renderMarkdownInto(md, text);
    });
  }

  function scheduleRender(): void {
    if (frame !== null || finished) return;
    frame = window.requestAnimationFrame(renderNow);
  }

  function appendCard(call: ToolCall, summary: string): ToolCardElements {
    const card = createToolCard(call, summary, cardMap);
    withAutoScroll(() => tools.appendChild(card.root));
    return card;
  }

  return {
    root,
    appendText(delta: string): void {
      if (finished) return;
      text += delta;
      scheduleRender();
    },
    finalize(finalText: string): void {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      text = finalText;
      withAutoScroll(() => {
        md.hidden = text.trim().length === 0;
        renderMarkdownInto(md, text);
      });
    },
    addToolCall(call: ToolCall, summary: string): void {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      appendCard(call, summary);
    },
    setToolResult(call: ToolCall, result: ToolResult, status: ToolStatus): void {
      let card = cardMap.get(call.id);
      if (!card) card = appendCard(call, "");
      applyToolResult(card, result, status);
      withAutoScroll(() => {
        // Re-append not needed; card already in DOM.
      });
    },
    showError(message: string): void {
      const node = el("div", "msg-error", message);
      withAutoScroll(() => root.querySelector(".bubble")!.appendChild(node));
    },
    note(message: string): void {
      const node = el("div", "msg-note", message);
      withAutoScroll(() => root.querySelector(".bubble")!.appendChild(node));
    },
    finish(): void {
      if (finished) return;
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      finished = true;
      root.classList.remove("streaming");
      if (!root.querySelector(".bubble")!.hasChildNodes()) {
        root.remove();
      }
    },
  };
}

function buildEmptyState(): HTMLElement {
  const wrapper = el("div", "empty-state");
  const logo = el("img", "empty-logo");
  logo.src = "./icon.svg";
  logo.alt = "";
  logo.width = 64;
  logo.height = 64;
  const title = el("h1", undefined, "What are we building?");
  const subtitle = el(
    "p",
    "empty-sub",
    settings.mode === "local"
      ? "FreeCode runs right in this browser. Files live in a private virtual workspace on this device, so it works on Android, iOS, and desktop — even offline with the demo model."
      : "Connected to the FreeCode server. The agent can read, edit, and run commands in the server workspace.",
  );
  wrapper.append(logo, title, subtitle);

  const suggestions = el("div", "suggestions");
  const items =
    settings.mode === "local"
      ? [
          "Create a hello-world web page: index.html and styles.css.",
          "Write a JavaScript function that reverses a string, with a few example checks.",
          "List the files in this workspace.",
        ]
      : [
          "Summarize this project and its structure.",
          "Find TODOs and fix the most important one.",
          "Run the tests and explain any failures.",
        ];
  for (const text of items) {
    const button = el("button", "suggestion", text);
    button.type = "button";
    button.addEventListener("click", () => {
      promptEl.value = text;
      autoGrowPrompt();
      void submitPrompt();
    });
    suggestions.appendChild(button);
  }
  wrapper.appendChild(suggestions);
  return wrapper;
}

function renderSession(): void {
  messagesEl.textContent = "";
  replayToolCards = new Map();
  if (session.messages.length === 0) {
    messagesEl.appendChild(buildEmptyState());
    return;
  }
  for (const message of session.messages) {
    if (message.role === "user") {
      if (isCompactionSummary(message)) appendCompactionSummary(message.content);
      else appendUserBubble(message.content);
    } else if (message.role === "assistant") {
      const { root, md, tools } = createAssistantShell();
      if (message.content.trim().length > 0) {
        renderMarkdownInto(md, message.content);
      } else {
        md.hidden = true;
      }
      for (const call of message.toolCalls ?? []) {
        const card = createToolCard(call, "", replayToolCards);
        tools.appendChild(card.root);
      }
      messagesEl.appendChild(root);
    } else if (message.role === "tool") {
      const call: ToolCall = {
        id: message.toolCallId ?? "",
        name: message.toolName ?? "tool",
        arguments: "",
      };
      let card = message.toolCallId ? replayToolCards.get(message.toolCallId) : undefined;
      if (!card) {
        // Orphan tool message (for example after a reload mid-history).
        const { root, tools } = createAssistantShell();
        card = createToolCard(call, "", replayToolCards);
        tools.appendChild(card.root);
        messagesEl.appendChild(root);
      }
      applyToolResult(
        card,
        { output: message.content, isError: message.isError },
        message.isError ? "error" : "ok",
      );
    }
  }
  scrollToBottom();
}

function renderSessionList(): void {
  sessionListEl.textContent = "";
  if (summaries.length === 0) {
    const query = sessionQuery.trim();
    const empty = el(
      "div",
      "session-empty",
      query
        ? `No sessions match "${query}".`
        : "No saved sessions yet. Start chatting and it will show up here.",
    );
    sessionListEl.appendChild(empty);
    return;
  }
  for (const summary of summaries) {
    const row = el("div", `session-item${summary.id === session.id ? " active" : ""}`);
    const openBtn = el("button", "session-open");
    openBtn.type = "button";
    openBtn.appendChild(el("span", "session-title", summary.title));
    const metaParts = [formatRelativeTime(summary.updatedAt), `${summary.messageCount} msg${summary.messageCount === 1 ? "" : "s"}`];
    openBtn.appendChild(el("span", "session-meta", metaParts.join(" · ")));
    openBtn.addEventListener("click", () => {
      void openSession(summary.id);
    });
    const deleteBtn = el("button", "session-delete", "×");
    deleteBtn.type = "button";
    deleteBtn.title = "Delete session";
    deleteBtn.setAttribute("aria-label", `Delete session ${summary.title}`);
    deleteBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteSession(summary);
    });
    row.append(openBtn, deleteBtn);
    sessionListEl.appendChild(row);
  }
}

/* -------------------------------------------------------------------------- */
/* Composer, chips & mode UI                                                  */
/* -------------------------------------------------------------------------- */

function autoGrowPrompt(): void {
  promptEl.style.height = "auto";
  const next = Math.min(promptEl.scrollHeight, 220);
  promptEl.style.height = `${Math.max(next, 24)}px`;
}

function updateComposerUI(): void {
  btnSend.classList.toggle("hidden", running);
  btnStop.classList.toggle("hidden", !running);
  btnCompact.disabled = running;
  composerEl.classList.toggle("running", running);

  chipAuto.classList.toggle("active", settings.autoApprove);
  chipAuto.setAttribute("aria-pressed", String(settings.autoApprove));
  chipPlan.classList.toggle("active", settings.planMode);
  chipPlan.setAttribute("aria-pressed", String(settings.planMode));

  if (settings.mode === "local") {
    const label = settings.modelId.trim()
      ? localModelRef(settings)
      : `${settings.providerId} (no model)`;
    modelTextEl.textContent = label;
    modeChipEl.textContent = "Local";
    modeChipEl.title = "Local browser workspace";
    modeChipEl.classList.remove("remote");
    composerHintEl.textContent = settings.autoApprove
      ? "Local workspace · auto-approve on · files stay in this browser"
      : "Local workspace · files stay in this browser · bash is unavailable";
  } else {
    const modelLabel = settings.remoteModel.trim() || (remoteInfo?.defaultModel ?? "Server default");
    modelTextEl.textContent = modelLabel;
    modeChipEl.textContent = "Remote";
    modeChipEl.title = "Connected to a FreeCode server";
    modeChipEl.classList.add("remote");
    composerHintEl.textContent =
      "Remote server · " +
      (remoteInfo ? `connected (${remoteInfo.name} v${remoteInfo.version})` : "not connected") +
      (settings.autoApprove ? " · auto-approve on" : " · ask permissions are denied unless auto-approve is on");
  }
  btnModel.title = `Model: ${modelTextEl.textContent} — click to change`;
  chipAuto.title =
    settings.mode === "remote"
      ? "Auto-approve tool permissions on the server (remote mode has no interactive approval prompt)"
      : 'Auto-approve "ask" permissions; deny rules still apply';
}

function updateModeUI(): void {
  if (settings.mode === "local") {
    storageNoteEl.textContent = "Local workspace · saved in this browser";
  } else if (remoteInfo) {
    storageNoteEl.textContent = `${remoteInfo.name} v${remoteInfo.version} · ${remoteInfo.cwd}`;
  } else if (remoteError) {
    storageNoteEl.textContent = "Server unreachable";
  } else {
    storageNoteEl.textContent = "Remote mode";
  }
  updateComposerUI();
}

function setRunning(value: boolean): void {
  running = value;
  updateComposerUI();
}

function requestPermission(request: PermissionRequest): Promise<boolean> {
  denyPendingPermission();
  return new Promise<boolean>((resolve) => {
    const bar = el("div", "permission-bar");
    bar.setAttribute("role", "alertdialog");
    bar.setAttribute("aria-label", `Allow ${request.tool}?`);
    const info = el("div", "perm-info");
    const title = el("div", "perm-title");
    title.append("Allow ", el("strong", undefined, request.tool), "?");
    const summary = el("div", "perm-summary", request.summary || "(no details)");
    const kind = el("div", "perm-kind", `Permission category: ${request.kind}`);
    info.append(title, summary, kind);
    const actions = el("div", "perm-actions");
    const allowBtn = el("button", "btn small primary", "Allow once");
    allowBtn.type = "button";
    const denyBtn = el("button", "btn small", "Deny");
    denyBtn.type = "button";

    const finish = (allow: boolean): void => {
      if (pendingPermission) pendingPermission = null;
      permissionSlot.textContent = "";
      resolve(allow);
    };
    allowBtn.addEventListener("click", () => finish(true));
    denyBtn.addEventListener("click", () => finish(false));
    pendingPermission = { resolve: finish };
    actions.append(allowBtn, denyBtn);
    bar.append(info, actions);
    permissionSlot.textContent = "";
    permissionSlot.appendChild(bar);
    allowBtn.focus();
  });
}

function denyPendingPermission(): void {
  if (!pendingPermission) return;
  const pending = pendingPermission;
  pendingPermission = null;
  pending.resolve(false);
}

function stopRun(): void {
  denyPendingPermission();
  if (activeController) activeController.abort();
}

/* -------------------------------------------------------------------------- */
/* Prompt submission                                                          */
/* -------------------------------------------------------------------------- */

function createRunEventHandler(
  controller: AbortController,
  cardMap: Map<string, ToolCardElements>,
): {
  onEvent: (event: AgentEvent) => void;
  getBubble: () => AssistantBubble | null;
  finish: () => void;
  hadError: () => boolean;
} {
  let bubble: AssistantBubble | null = null;
  let sawError = false;

  const ensureBubble = (): AssistantBubble => {
    if (!bubble) {
      bubble = createAssistantBubble(cardMap);
    }
    return bubble;
  };

  const onEvent = (event: AgentEvent): void => {
    switch (event.type) {
      case "step-start":
        if (bubble) {
          bubble.finish();
          bubble = null;
        }
        break;
      case "text-delta":
        ensureBubble().appendText(event.text);
        break;
      case "assistant-message": {
        const current = ensureBubble();
        current.finalize(event.message.content);
        if (!event.message.toolCalls?.length && event.message.content.trim().length === 0) {
          // Nothing visible in this step; keep the bubble for later events.
        }
        break;
      }
      case "tool-call":
        ensureBubble().addToolCall(event.call, event.summary);
        break;
      case "permission-denied":
        ensureBubble().setToolResult(
          event.call,
          { output: `Permission denied: ${event.reason}`, isError: true },
          "denied",
        );
        break;
      case "tool-result":
        ensureBubble().setToolResult(event.call, event.result, event.result.isError ? "error" : "ok");
        break;
      case "compaction":
        ensureBubble().note(
          `Compacted ${event.removedMessages} earlier message${event.removedMessages === 1 ? "" : "s"} into a summary (kept ${event.keptMessages}).`,
        );
        break;
      case "error":
        if (event.message === "Aborted") {
          ensureBubble().note("Stopped by user.");
        } else {
          sawError = true;
          ensureBubble().showError(event.message);
        }
        break;
      default:
        break;
    }
    void controller;
  };

  return {
    onEvent,
    getBubble: () => bubble,
    finish: () => {
      if (bubble) bubble.finish();
      bubble = null;
    },
    hadError: () => sawError,
  };
}

async function sendLocalPrompt(text: string): Promise<void> {
  try {
    validateLocalSettings(settings);
  } catch (error) {
    toast(errorText(error), "error");
    openSettings();
    return;
  }

  const controller = new AbortController();
  activeController = controller;
  liveToolCards = new Map();
  setRunning(true);
  messagesEl.querySelector(".empty-state")?.remove();
  appendUserBubble(text);
  scrollToBottom();

  const handler = createRunEventHandler(controller, liveToolCards);

  try {
    const result = await runLocalAgent({
      settings: { ...settings },
      workspace,
      session,
      prompt: text,
      signal: controller.signal,
      askPermission: requestPermission,
      onEvent: handler.onEvent,
      saveSession: async (updated) => {
        session = updated;
        await store.save(updated);
        sessionPersisted = true;
      },
    });
    session = result.session;
  } catch (error) {
    if (controller.signal.aborted || isAbortLike(error)) {
      if (!handler.getBubble()) handler.onEvent({ type: "error", message: "Aborted" });
    } else if (!handler.hadError()) {
      if (handler.getBubble()) handler.finish();
      const failed = createAssistantBubble(liveToolCards);
      failed.showError(errorText(error));
    }
  } finally {
    handler.finish();
    if (activeController === controller) {
      activeController = null;
      denyPendingPermission();
      setRunning(false);
    }
    persistBrowserWorkspace(workspace);
    if (!filesListEl.hidden) renderFilesList();
    await refreshSessions();
    if (session.messages.length === 0) renderSession();
    renderSessionList();
  }
}

async function sendRemotePrompt(text: string): Promise<void> {
  if (!settings.serverUrl) {
    toast("Set the FreeCode server URL in Settings first.", "error");
    openSettings();
    return;
  }

  const controller = new AbortController();
  activeController = controller;
  liveToolCards = new Map();
  setRunning(true);

  try {
    if (!sessionPersisted) {
      try {
        session = await remote.createRemoteSession(settings.serverUrl, settings.token, {
          cwd: settings.remoteCwd || undefined,
          model: settings.remoteModel.trim() || undefined,
        });
        sessionPersisted = true;
      } catch (error) {
        setRunning(false);
        activeController = null;
        toast(errorText(error), "error");
        void refreshRemoteInfo();
        return;
      }
    }

    messagesEl.querySelector(".empty-state")?.remove();
    appendUserBubble(text);
    scrollToBottom();

    const handler = createRunEventHandler(controller, liveToolCards);
    try {
      const result = await remote.promptRemote({
        serverUrl: settings.serverUrl,
        token: settings.token,
        sessionId: session.id,
        prompt: text,
        model: settings.remoteModel.trim() || undefined,
        auto: settings.autoApprove,
        plan: settings.planMode,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "done") session = event.session;
          handler.onEvent(event);
        },
      });
      if (result.session) session = result.session;
    } catch (error) {
      if (controller.signal.aborted || isAbortLike(error)) {
        if (!handler.getBubble()) handler.onEvent({ type: "error", message: "Aborted" });
      } else if (!handler.hadError()) {
        if (handler.getBubble()) handler.finish();
        const failed = createAssistantBubble(liveToolCards);
        failed.showError(errorText(error));
      }
    } finally {
      handler.finish();
    }
    await refreshSessions();
    renderSessionList();
  } finally {
    if (activeController === controller) {
      activeController = null;
      setRunning(false);
    }
  }
}

async function submitPrompt(): Promise<void> {
  if (running) return;
  const text = promptEl.value.trim();
  if (!text) return;
  promptEl.value = "";
  autoGrowPrompt();
  const task = settings.mode === "remote" ? sendRemotePrompt(text) : sendLocalPrompt(text);
  activeRunPromise = task;
  try {
    await task;
  } finally {
    if (activeRunPromise === task) activeRunPromise = null;
  }
  promptEl.focus();
}

/* -------------------------------------------------------------------------- */
/* Sessions                                                                   */
/* -------------------------------------------------------------------------- */

async function refreshSessions(): Promise<void> {
  const seq = ++sessionRefreshSeq;
  const query = sessionQuery.trim();
  let next: SessionSummary[] = [];
  if (settings.mode === "local") {
    try {
      next = query ? await store.search(query) : await store.list();
    } catch {
      next = [];
    }
  } else if (settings.serverUrl) {
    try {
      next = await remote.listRemoteSessions(settings.serverUrl, settings.token, { query });
      remoteError = null;
    } catch (error) {
      next = [];
      remoteError = errorText(error);
    }
  }
  if (seq !== sessionRefreshSeq) return;
  summaries = next;
  renderSessionList();
  updateModeUI();
}

function resetSession(): void {
  const modelRef =
    settings.mode === "local"
      ? settings.modelId.trim()
        ? localModelRef(settings)
        : undefined
      : settings.remoteModel.trim() || undefined;
  session = createSession({ cwd: BROWSER_WORKSPACE_CWD, model: modelRef });
  sessionPersisted = false;
  permissionSlot.textContent = "";
  denyPendingPermission();
  renderSession();
  renderSessionList();
  updateComposerUI();
}

function newSession(): void {
  if (running) {
    toast("Stop the current response before starting a new chat.", "info");
    return;
  }
  resetSession();
  closeDrawers();
  promptEl.focus();
}

async function openSession(id: string): Promise<void> {
  if (running) {
    toast("Stop the current response before switching sessions.", "info");
    return;
  }
  try {
    let loaded: Session | null = null;
    if (settings.mode === "local") {
      loaded = await store.load(id);
    } else if (settings.serverUrl) {
      loaded = await remote.fetchRemoteSession(settings.serverUrl, settings.token, id);
    }
    if (!loaded) {
      toast("Session not found.", "error");
      await refreshSessions();
      return;
    }
    session = loaded;
    sessionPersisted = true;
    permissionSlot.textContent = "";
    denyPendingPermission();
    renderSession();
    renderSessionList();
    closeDrawers();
    updateComposerUI();
  } catch (error) {
    toast(errorText(error), "error");
  }
}

async function deleteSession(summary: SessionSummary): Promise<void> {
  if (running && summary.id === session.id) {
    toast("Stop the current response before deleting this session.", "info");
    return;
  }
  const ok = window.confirm(`Delete session "${summary.title}"? This cannot be undone.`);
  if (!ok) return;
  try {
    if (settings.mode === "local") {
      await store.delete(summary.id);
    } else if (settings.serverUrl) {
      await remote.deleteRemoteSession(settings.serverUrl, settings.token, summary.id);
    }
    if (summary.id === session.id) {
      newSession();
    }
    await refreshSessions();
  } catch (error) {
    toast(errorText(error), "error");
  }
}

/* -------------------------------------------------------------------------- */
/* Settings dialog                                                            */
/* -------------------------------------------------------------------------- */

function setSettingsError(message: string): void {
  settingsErrorEl.textContent = message;
  settingsErrorEl.hidden = message.length === 0;
}

function setCatalogStatus(message: string, isError: boolean): void {
  modelCatalogStatusEl.textContent = message;
  modelCatalogStatusEl.classList.toggle("error", isError);
}

function resetLocalCatalog(): void {
  localCatalogSeq++;
  localCatalogModels = [];
  modelFilterInput.value = "";
  modelFilterInput.disabled = true;
  modelPickerSelect.textContent = "";
  const placeholder = el("option");
  placeholder.value = "";
  placeholder.textContent = "Fetch models to browse the catalog";
  modelPickerSelect.appendChild(placeholder);
  modelPickerSelect.disabled = true;
  btnFetchModels.disabled = false;
  setCatalogStatus(CATALOG_HINT, false);
}

function renderLocalCatalog(): void {
  const freeOnly = modelsFreeOnlyInput.checked;
  const terms = modelFilterInput.value
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const filtered = localCatalogModels.filter((model) => {
    if (freeOnly && !model.free) return false;
    if (terms.length === 0) return true;
    const haystack = `${model.id} ${model.name ?? ""}`.toLowerCase();
    return terms.every((term) => (term === "free" ? Boolean(model.free) : haystack.includes(term)));
  });
  modelPickerSelect.textContent = "";
  const placeholder = el("option");
  placeholder.value = "";
  placeholder.textContent =
    filtered.length === 0
      ? `No matching models (${localCatalogModels.length} fetched)`
      : `Choose a model (${filtered.length} of ${localCatalogModels.length})`;
  modelPickerSelect.appendChild(placeholder);
  for (const model of filtered) {
    const option = el("option");
    option.value = model.id;
    const meta = formatDiscoveredModel(model);
    const suffix = [meta, model.name].filter(Boolean).join(" · ");
    option.textContent = suffix ? `${model.id} — ${suffix}` : model.id;
    modelPickerSelect.appendChild(option);
  }
  modelFilterInput.disabled = localCatalogModels.length === 0;
  modelPickerSelect.disabled = filtered.length === 0;
}

async function fetchLocalCatalog(): Promise<void> {
  const choice = getProviderChoice(providerSelect.value);
  const seq = ++localCatalogSeq;
  const formSettings: WebSettings = {
    ...settings,
    providerId: choice.id,
    providerType: choice.type,
    modelId: modelInput.value.trim() || choice.defaultModel || "model",
    smallModel: smallModelInput.value.trim(),
    baseURL: baseURLInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    extraApiKeys: extraKeysInput.value,
  };
  btnFetchModels.disabled = true;
  setCatalogStatus(`Fetching models from ${choice.label}…`, false);
  try {
    const models = await discoverLocalModels(formSettings, { timeoutMs: 12_000 });
    if (seq !== localCatalogSeq) return;
    localCatalogModels = models;
    renderLocalCatalog();
    const freeCount = models.filter((model) => model.free).length;
    setCatalogStatus(
      `Loaded ${models.length} model${models.length === 1 ? "" : "s"} from ${choice.label}${freeCount > 0 ? ` (${freeCount} free)` : ""}. Pick one above or type an ID.`,
      false,
    );
  } catch (error) {
    if (seq !== localCatalogSeq) return;
    localCatalogModels = [];
    modelPickerSelect.textContent = "";
    const placeholder = el("option");
    placeholder.value = "";
    placeholder.textContent = "Could not load models";
    modelPickerSelect.appendChild(placeholder);
    modelPickerSelect.disabled = true;
    modelFilterInput.disabled = true;
    setCatalogStatus(
      `Could not fetch models: ${errorText(error)}. OpenRouter's public catalog works without a key; other providers need a valid key and browser CORS access.`,
      true,
    );
  } finally {
    if (seq === localCatalogSeq) btnFetchModels.disabled = false;
  }
}

function setRemoteModelsStatus(message: string, isError: boolean): void {
  remoteModelsStatusEl.textContent = message;
  remoteModelsStatusEl.classList.toggle("error", isError);
}

function updateRemoteCatalogStatus(): void {
  if (!remoteCatalogModels) return;
  const shown = remoteModelsFreeInput.checked
    ? remoteCatalogModels.filter((model) => model.free)
    : remoteCatalogModels;
  const freeCount = remoteCatalogModels.filter((model) => model.free).length;
  const warnings = remoteCatalogWarnings.length > 0 ? ` Warnings: ${remoteCatalogWarnings.join("; ")}` : "";
  setRemoteModelsStatus(
    `Showing ${shown.length} of ${remoteCatalogModels.length} server model${remoteCatalogModels.length === 1 ? "" : "s"}${remoteModelsFreeInput.checked ? " (free only)" : ""}${freeCount > 0 ? ` · ${freeCount} free` : ""}.${warnings}`,
    false,
  );
}

function applyRemoteCatalog(): void {
  if (!remoteCatalogModels || !remoteCatalogInfo) return;
  const models = remoteModelsFreeInput.checked
    ? remoteCatalogModels.filter((model) => model.free)
    : remoteCatalogModels;
  remoteInfo = { ...remoteCatalogInfo, models };
  populateRemoteModels(remoteInfo, remoteModelSelect.value || settings.remoteModel);
  updateRemoteCatalogStatus();
}

async function refreshRemoteCatalog(): Promise<void> {
  const url = serverURLInput.value.trim().replace(/\/+$/, "");
  const token = tokenInput.value.trim();
  if (!url) {
    setRemoteModelsStatus("Enter a server URL first.", true);
    return;
  }
  const seq = ++remoteCatalogSeq;
  btnRefreshRemoteModels.disabled = true;
  setRemoteModelsStatus("Fetching live models from the server…", false);
  try {
    let baseInfo = remoteInfo;
    if (!baseInfo || settings.serverUrl !== url || settings.token !== token) {
      baseInfo = await remote.fetchRemoteInfo(url, token);
    }
    // Fetch the full list and filter locally so the Free only checkbox updates instantly.
    const result = await remote.refreshRemoteModels(url, token);
    if (seq !== remoteCatalogSeq) return;
    remoteCatalogInfo = baseInfo;
    remoteCatalogModels = result.models;
    remoteCatalogWarnings = result.warnings ?? [];
    applyRemoteCatalog();
  } catch (error) {
    if (seq !== remoteCatalogSeq) return;
    setRemoteModelsStatus(`Could not fetch server models: ${errorText(error)}`, true);
  } finally {
    if (seq === remoteCatalogSeq) btnRefreshRemoteModels.disabled = false;
  }
}

function updateProviderFields(): void {
  const choice = getProviderChoice(providerSelect.value);
  resetLocalCatalog();
  modelDatalist.textContent = "";
  for (const model of choice.models) {
    const option = el("option");
    option.value = model;
    modelDatalist.appendChild(option);
  }
  modelInput.placeholder = choice.defaultModel
    ? `e.g. ${choice.defaultModel}`
    : "e.g. gpt-4o-mini or my-model";
  const isMock = choice.type === "mock";
  baseURLInput.closest(".field")?.classList.toggle("hidden", isMock);
  apiKeyInput.closest(".field")?.classList.toggle("hidden", isMock);
  extraKeysInput.closest(".field")?.classList.toggle("hidden", isMock);
  openRouterLoginRow.classList.toggle("hidden", choice.id !== "openrouter");
  openRouterLoginStatusEl.classList.remove("error");
  openRouterLoginStatusEl.textContent = OPENROUTER_LOGIN_HINT;
  baseURLInput.placeholder =
    choice.baseURL || (choice.needsBaseURL ? "https://api.example.com/v1" : "https://…");
  baseurlHintEl.textContent = choice.needsBaseURL
    ? "Required for a custom endpoint."
    : choice.baseURL
      ? `Optional override. Default: ${choice.baseURL}`
      : "Optional base URL.";
  apikeyLabelEl.textContent =
    choice.id === "ollama" ? "API key (usually not needed)" : "API key";
  apiKeyInput.placeholder = choice.apiKeyEnv ? `${choice.apiKeyEnv} value` : "Paste API key";
  providerNoteEl.textContent = choice.note;
}

function setRemoteStatus(message: string, isError: boolean): void {
  remoteStatusEl.textContent = message;
  remoteStatusEl.classList.toggle("error", isError);
}

function populateRemoteModels(info: remote.RemoteInfo | null, selected: string): void {
  remoteModelSelect.textContent = "";
  const defaultOption = el("option");
  defaultOption.value = "";
  defaultOption.textContent = info?.defaultModel
    ? `Server default (${info.defaultModel})`
    : "Server default";
  remoteModelSelect.appendChild(defaultOption);

  const seen = new Set<string>();
  for (const model of info?.models ?? []) {
    if (seen.has(model.ref)) continue;
    seen.add(model.ref);
    const option = el("option");
    option.value = model.ref;
    const flags: string[] = [];
    if (model.available === false) flags.push("not configured on server");
    if (model.ref === info?.defaultModel) flags.push("default");
    const meta = formatDiscoveredModel({
      id: model.model,
      name: model.name,
      contextLength: model.contextLength,
      promptPricePerMillion: model.promptPricePerMillion,
      completionPricePerMillion: model.completionPricePerMillion,
      free: model.free,
    });
    if (meta) flags.push(meta);
    option.textContent = `${model.ref}${flags.length ? ` — ${flags.join(", ")}` : ""}`;
    remoteModelSelect.appendChild(option);
  }
  if (selected && !seen.has(selected)) {
    const custom = el("option");
    custom.value = selected;
    custom.textContent = selected;
    remoteModelSelect.appendChild(custom);
  }
  remoteModelSelect.value = selected;
  if (remoteModelSelect.value !== selected) remoteModelSelect.value = "";
}

function fillSettingsForm(): void {
  setSettingsError("");
  remoteCatalogSeq++;
  remoteCatalogModels = null;
  remoteCatalogInfo = null;
  remoteCatalogWarnings = [];
  setRemoteModelsStatus("", false);
  btnRefreshRemoteModels.disabled = false;
  for (const radio of modeRadios) radio.checked = radio.value === settings.mode;
  const choice = getProviderChoice(settings.providerId);
  providerSelect.value = choice.id;
  modelInput.value = settings.modelId;
  smallModelInput.value = settings.smallModel;
  baseURLInput.value = settings.baseURL;
  apiKeyInput.value = settings.apiKey;
  extraKeysInput.value = settings.extraApiKeys;
  serverURLInput.value =
    settings.serverUrl || (/^https?:$/.test(location.protocol) ? location.origin : "");
  tokenInput.value = settings.token;
  remoteCwdInput.value = settings.remoteCwd;
  updateProviderFields();
  updateSettingsModeSections();
  populateRemoteModels(remoteInfo, settings.remoteModel);
  if (remoteInfo) {
    setRemoteStatus(
      `Connected: ${remoteInfo.name} v${remoteInfo.version} · workspace ${remoteInfo.cwd} · default model ${remoteInfo.defaultModel ?? "none"}`,
      false,
    );
  } else if (remoteError) {
    setRemoteStatus(`Not connected: ${remoteError}`, true);
  } else {
    setRemoteStatus("Not connected. Click Connect to test the server.", false);
  }
  // Avoid clobbering the server URL with same-origin default when remote info exists.
  if (settings.serverUrl) serverURLInput.value = settings.serverUrl;
}

async function beginOpenRouterWebLogin(): Promise<void> {
  setSettingsError("");
  const choice = getProviderChoice(providerSelect.value);
  if (choice.id !== "openrouter") {
    setSettingsError("Browser sign-in is available for OpenRouter. Select OpenRouter first.");
    return;
  }
  btnOpenRouterLogin.disabled = true;
  openRouterLoginStatusEl.classList.remove("error");
  openRouterLoginStatusEl.textContent = "Redirecting to OpenRouter…";
  const callbackUrl = `${location.origin}${location.pathname}`;
  try {
    const { authUrl } = await startOpenRouterWebLogin({
      callbackUrl,
      draft: {
        mode: modeRadios.find((radio) => radio.checked)?.value === "remote" ? "remote" : "local",
        modelId: modelInput.value.trim(),
        smallModel: smallModelInput.value.trim(),
        baseURL: baseURLInput.value.trim(),
        extraApiKeys: extraKeysInput.value,
      },
    });
    location.assign(authUrl);
  } catch (error) {
    btnOpenRouterLogin.disabled = false;
    openRouterLoginStatusEl.classList.add("error");
    openRouterLoginStatusEl.textContent = errorText(error);
    setSettingsError(`Could not start OpenRouter sign-in: ${errorText(error)}`);
  }
}

function updateSettingsModeSections(): void {
  const mode = modeRadios.find((radio) => radio.checked)?.value ?? settings.mode;
  settingsLocalSection.hidden = mode !== "local";
  settingsRemoteSection.hidden = mode !== "remote";
}

function openSettings(): void {
  fillSettingsForm();
  if (typeof settingsDialog.showModal === "function") {
    if (!settingsDialog.open) settingsDialog.showModal();
  } else {
    settingsDialog.setAttribute("open", "");
  }
}

function closeSettings(): void {
  if (typeof settingsDialog.close === "function") {
    if (settingsDialog.open) settingsDialog.close();
  } else {
    settingsDialog.removeAttribute("open");
  }
}

async function refreshRemoteInfo(showErrorToast = false): Promise<void> {
  if (settings.mode !== "remote" || !settings.serverUrl) {
    remoteInfo = null;
    remoteError = null;
    updateModeUI();
    return;
  }
  try {
    remoteInfo = await remote.fetchRemoteInfo(settings.serverUrl, settings.token);
    remoteError = null;
  } catch (error) {
    remoteInfo = null;
    remoteError = errorText(error);
    if (showErrorToast) toast(`Connection failed: ${remoteError}`, "error");
  }
  updateModeUI();
  if (settingsDialog.open) {
    populateRemoteModels(remoteInfo, remoteModelSelect.value || settings.remoteModel);
    setRemoteStatus(
      remoteInfo
        ? `Connected: ${remoteInfo.name} v${remoteInfo.version} · workspace ${remoteInfo.cwd} · default model ${remoteInfo.defaultModel ?? "none"}`
        : `Not connected: ${remoteError ?? "unknown error"}`,
      !remoteInfo,
    );
  }
}

async function applySettingsChange(previous: WebSettings): Promise<void> {
  const connectionChanged =
    previous.mode !== settings.mode ||
    previous.serverUrl !== settings.serverUrl ||
    previous.token !== settings.token;

  if (connectionChanged) {
    sessionQuery = "";
    sessionSearchInput.value = "";
    if (sessionSearchTimer !== undefined) {
      window.clearTimeout(sessionSearchTimer);
      sessionSearchTimer = undefined;
    }
    if (running) {
      stopRun();
      // Let the aborted run unwind before switching workspaces/modes so a session id from
      // the previous mode or server is never carried over.
      await activeRunPromise?.catch(() => undefined);
    }
    if (document.body.classList.contains("files-open") || document.body.classList.contains("sidebar-open")) {
      closeDrawers();
    }
    newSession();
    await refreshRemoteInfo(true);
    await refreshSessions();
    if (settings.mode === "remote" && remoteInfo) {
      toast(`Connected to ${remoteInfo.name} v${remoteInfo.version}`, "success");
    } else if (settings.mode === "local") {
      toast("Switched to local browser workspace.", "success");
    }
  } else {
    if (settings.mode === "local") {
      session.model = settings.modelId.trim() ? localModelRef(settings) : session.model;
    } else if (settings.remoteModel.trim()) {
      session.model = settings.remoteModel.trim();
    }
    updateModeUI();
    updateComposerUI();
    if (settings.mode === "local") {
      toast(
        `Using ${settings.modelId.trim() ? localModelRef(settings) : "no model"} in local mode.`,
        "success",
      );
    }
  }
  renderSessionList();
}

/* -------------------------------------------------------------------------- */
/* Workspace files panel (local mode)                                         */
/* -------------------------------------------------------------------------- */

function renderFilesList(): void {
  filesListEl.textContent = "";
  if (settings.mode === "remote") {
    filesListEl.appendChild(
      el(
        "div",
        "files-note",
        remoteInfo
          ? `Files are read and edited by the agent on the server (${remoteInfo.cwd}). Use the chat to ask about or change them.`
          : "Connect to a server in Settings to use remote workspace tools.",
      ),
    );
    return;
  }
  const files = workspace.listAllFiles();
  if (files.length === 0) {
    filesListEl.appendChild(
      el(
        "div",
        "files-note",
        "No files yet. Ask the agent to create something, or add a file with + above. Files stay in this browser.",
      ),
    );
    return;
  }
  for (const filePath of files) {
    const row = el("button", `file-row${editingFile === filePath ? " active" : ""}`);
    row.type = "button";
    row.appendChild(el("span", "file-icon", "▤"));
    row.appendChild(el("span", "file-name", filePath.replace(/^\/+/, "")));
    row.addEventListener("click", () => {
      void openFileEditor(filePath);
    });
    filesListEl.appendChild(row);
  }
}

async function openFileEditor(filePath: string | null): Promise<void> {
  if (settings.mode === "remote") return;
  if (filePath === null) {
    editingFile = null;
    fileNameInput.value = "/";
    fileContentInput.value = "";
  } else {
    try {
      const content = await workspace.readFile(filePath);
      editingFile = filePath;
      fileNameInput.value = filePath;
      fileContentInput.value = content;
    } catch (error) {
      toast(errorText(error), "error");
      return;
    }
  }
  filesListEl.hidden = true;
  fileEditorEl.hidden = false;
  fileEditorEl.classList.remove("hidden");
  renderFilesList();
  (filePath === null ? fileNameInput : fileContentInput).focus();
}

function closeFileEditor(): void {
  fileEditorEl.hidden = true;
  fileEditorEl.classList.add("hidden");
  filesListEl.hidden = false;
  editingFile = null;
  renderFilesList();
}

async function saveFileFromEditor(): Promise<void> {
  const rawName = fileNameInput.value.trim();
  if (!rawName) {
    toast("Enter a file path, for example /notes.md", "error");
    fileNameInput.focus();
    return;
  }
  let filePath: string;
  try {
    filePath = normalizeLogicalPath(rawName);
  } catch (error) {
    toast(errorText(error), "error");
    return;
  }
  if (filePath === "/") {
    toast("Enter a file path, for example /notes.md", "error");
    fileNameInput.focus();
    return;
  }
  if (editingFile && editingFile !== filePath) {
    const existing = workspace.listAllFiles().includes(filePath);
    if (existing && !window.confirm(`Overwrite existing file ${filePath}?`)) return;
  }
  try {
    await workspace.writeFile(filePath, fileContentInput.value);
    persistBrowserWorkspace(workspace);
    editingFile = filePath;
    fileNameInput.value = filePath;
    toast(`Saved ${filePath}`, "success");
    renderFilesList();
  } catch (error) {
    toast(errorText(error), "error");
  }
}

async function deleteFileFromEditor(): Promise<void> {
  if (!editingFile) {
    closeFileEditor();
    return;
  }
  const ok = window.confirm(`Delete ${editingFile}?`);
  if (!ok) return;
  await workspace.deleteFile(editingFile);
  persistBrowserWorkspace(workspace);
  toast(`Deleted ${editingFile}`, "info");
  closeFileEditor();
}

/* -------------------------------------------------------------------------- */
/* Event wiring                                                               */
/* -------------------------------------------------------------------------- */

async function compactCurrentSession(): Promise<void> {
  if (running) {
    toast("Stop the current response before compacting.", "info");
    return;
  }
  if (session.messages.length === 0) {
    toast("Nothing to compact yet.", "info");
    return;
  }
  btnCompact.disabled = true;
  try {
    if (settings.mode === "local") {
      const result = await compactLocalSession({ settings: { ...settings }, session });
      if (!result.compacted) {
        toast("Nothing to compact yet.", "info");
        return;
      }
      await store.save(session);
      sessionPersisted = true;
      renderSession();
      void refreshSessions();
      toast(
        `Compacted ${result.removedMessages} earlier messages into a summary (kept ${result.keptMessages}).`,
        "success",
      );
      return;
    }
    if (!settings.serverUrl) {
      toast("Set the FreeCode server URL in Settings first.", "error");
      openSettings();
      return;
    }
    if (!sessionPersisted) {
      toast("Nothing to compact yet.", "info");
      return;
    }
    const result = await remote.compactRemoteSession(settings.serverUrl, settings.token, session.id);
    session = result.session;
    if (!result.compacted) {
      toast("Nothing to compact yet.", "info");
      return;
    }
    renderSession();
    void refreshSessions();
    toast(
      `Compacted ${result.removedMessages} earlier messages into a summary (kept ${result.keptMessages}).`,
      "success",
    );
  } catch (error) {
    toast(`Compaction failed: ${errorText(error)}`, "error");
  } finally {
    btnCompact.disabled = running;
  }
}

function bindEvents(): void {
  btnMenu.addEventListener("click", () => {
    if (isMobileDrawerMode()) {
      document.body.classList.remove("files-open");
      document.body.classList.toggle("sidebar-open");
    } else {
      document.body.classList.toggle("sidebar-collapsed");
    }
    updateBackdrop();
  });

  btnFiles.addEventListener("click", () => {
    if (isFilesDrawerMode()) {
      document.body.classList.remove("sidebar-open");
      document.body.classList.toggle("files-open");
      renderFilesList();
    } else if (settings.mode === "local") {
      document.body.classList.toggle("files-hidden");
      renderFilesList();
    } else {
      toast("File tools run inside the server workspace in remote mode. Switch to Local mode to manage virtual files here.", "info");
      return;
    }
    updateBackdrop();
  });

  backdropEl.addEventListener("click", closeDrawers);

  btnNewSession.addEventListener("click", () => {
    newSession();
  });

  btnCompact.addEventListener("click", () => {
    void compactCurrentSession();
  });

  sessionSearchInput.addEventListener("input", () => {
    sessionQuery = sessionSearchInput.value.trim();
    if (sessionSearchTimer !== undefined) window.clearTimeout(sessionSearchTimer);
    sessionSearchTimer = window.setTimeout(() => {
      sessionSearchTimer = undefined;
      void refreshSessions();
    }, 180);
  });

  btnModel.addEventListener("click", openSettings);
  btnSettings.addEventListener("click", openSettings);

  chipAuto.addEventListener("click", () => {
    settings.autoApprove = !settings.autoApprove;
    saveSettings(settings);
    updateComposerUI();
  });

  chipPlan.addEventListener("click", () => {
    settings.planMode = !settings.planMode;
    saveSettings(settings);
    updateComposerUI();
  });

  composerEl.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitPrompt();
  });

  promptEl.addEventListener("input", autoGrowPrompt);
  promptEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submitPrompt();
    }
  });

  btnStop.addEventListener("click", stopRun);

  // Settings dialog
  for (const radio of modeRadios) {
    radio.addEventListener("change", () => {
      updateSettingsModeSections();
      setSettingsError("");
    });
  }

  providerSelect.textContent = "";
  for (const choice of WEB_PROVIDER_CHOICES) {
    const option = el("option");
    option.value = choice.id;
    option.textContent = choice.type === "mock" ? `${choice.label} (offline)` : choice.label;
    providerSelect.appendChild(option);
  }
  providerSelect.addEventListener("change", () => {
    const choice = getProviderChoice(providerSelect.value);
    modelInput.value = choice.defaultModel;
    baseURLInput.value = "";
    apiKeyInput.value = "";
    extraKeysInput.value = "";
    updateProviderFields();
  });

  btnOpenRouterLogin.addEventListener("click", () => {
    void beginOpenRouterWebLogin();
  });
  btnFetchModels.addEventListener("click", () => {
    void fetchLocalCatalog();
  });
  modelsFreeOnlyInput.addEventListener("change", () => {
    if (localCatalogModels.length > 0) renderLocalCatalog();
  });
  modelFilterInput.addEventListener("input", () => {
    if (localCatalogModels.length > 0) renderLocalCatalog();
  });
  modelPickerSelect.addEventListener("change", () => {
    if (modelPickerSelect.value) modelInput.value = modelPickerSelect.value;
  });
  btnRefreshRemoteModels.addEventListener("click", () => {
    void refreshRemoteCatalog();
  });
  remoteModelsFreeInput.addEventListener("change", () => {
    applyRemoteCatalog();
  });

  btnConnect.addEventListener("click", async () => {
    const url = serverURLInput.value.trim().replace(/\/+$/, "");
    const token = tokenInput.value.trim();
    if (!url) {
      setRemoteStatus("Enter a server URL first.", true);
      return;
    }
    setRemoteStatus("Connecting…", false);
    try {
      const info = await remote.fetchRemoteInfo(url, token);
      populateRemoteModels(info, remoteModelSelect.value || info.defaultModel || "");
      setRemoteStatus(
        `Connected: ${info.name} v${info.version} · workspace ${info.cwd} · default model ${info.defaultModel ?? "none"}`,
        false,
      );
    } catch (error) {
      setRemoteStatus(`Connection failed: ${errorText(error)}`, true);
    }
  });

  btnCancelSettings.addEventListener("click", closeSettings);
  settingsDialog.addEventListener("click", (event) => {
    if (event.target === settingsDialog) closeSettings();
  });

  settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const next: WebSettings = { ...settings };
    next.mode = modeRadios.find((radio) => radio.checked)?.value === "remote" ? "remote" : "local";
    const choice = getProviderChoice(providerSelect.value);
    next.providerId = choice.id;
    next.providerType = choice.type;
    next.modelId = modelInput.value.trim();
    next.smallModel = smallModelInput.value.trim();
    next.baseURL = baseURLInput.value.trim();
    next.apiKey = apiKeyInput.value.trim();
    next.extraApiKeys = extraKeysInput.value;
    next.serverUrl = serverURLInput.value.trim().replace(/\/+$/, "");
    next.token = tokenInput.value.trim();
    next.remoteModel = remoteModelSelect.value;
    next.remoteCwd = remoteCwdInput.value.trim();
    try {
      if (next.mode === "local") validateLocalSettings(next);
      else if (!next.serverUrl) throw new Error("Server URL is required for remote mode.");
    } catch (error) {
      setSettingsError(errorText(error));
      return;
    }
    const previous = settings;
    settings = next;
    saveSettings(settings);
    closeSettings();
    void applySettingsChange(previous);
  });

  btnClearData.addEventListener("click", () => {
    const ok = window.confirm(
      "Erase all FreeCode data stored in this browser (settings, API keys, local workspace files, and local sessions)?",
    );
    if (!ok) return;
    for (const key of safeStorage.keys("freecode.")) safeStorage.remove(key);
    location.reload();
  });

  // Files panel
  btnNewFile.addEventListener("click", () => {
    void openFileEditor(null);
  });
  btnCloseEditor.addEventListener("click", closeFileEditor);
  btnSaveFile.addEventListener("click", () => {
    void saveFileFromEditor();
  });
  btnDeleteFile.addEventListener("click", () => {
    void deleteFileFromEditor();
  });
  btnCloseFiles.addEventListener("click", () => {
    if (isFilesDrawerMode()) {
      document.body.classList.remove("files-open");
    } else {
      document.body.classList.add("files-hidden");
    }
    updateBackdrop();
  });

  window.addEventListener("resize", () => {
    if (!isMobileDrawerMode()) document.body.classList.remove("sidebar-open");
    if (!isFilesDrawerMode()) document.body.classList.remove("files-open");
    updateBackdrop();
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as unknown as typeof deferredInstallPrompt;
    btnInstall.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    btnInstall.hidden = true;
  });
  btnInstall.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    try {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } catch {
      // ignore
    }
    deferredInstallPrompt = null;
    btnInstall.hidden = true;
  });

  window.addEventListener("online", () => toast("Back online.", "success"));
  window.addEventListener("offline", () => toast("Offline — local mode keeps working.", "info"));
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

async function probeServer(origin: string): Promise<remote.RemoteInfo | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1800);
  try {
    return await remote.fetchRemoteInfo(origin, "", controller.signal);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function init(): Promise<void> {
  providerSelect.textContent = "";
  settings = loadSettings();
  const storedSettings = safeStorage.get(SETTINGS_KEY);
  const firstRun = storedSettings === null;
  const params = new URLSearchParams(location.search);
  const serverParam = params.get("server");
  const tokenParam = params.get("token");

  let oauthNotice: { text: string; ok: boolean } | null = null;
  if (params.has("code") || params.has("error")) {
    try {
      const completed = await handleOpenRouterCallback(location.search);
      if (completed) {
        settings = applyWebLoginDraft(settings, completed.key, completed.draft);
        oauthNotice = {
          text: `Signed in to OpenRouter — key ${maskSecret(completed.key)} saved.`,
          ok: true,
        };
      }
    } catch (error) {
      oauthNotice = { text: `OpenRouter sign-in failed: ${errorText(error)}`, ok: false };
    }
    try {
      const clean = new URL(location.href);
      for (const key of ["code", "state", "error", "error_description"]) {
        clean.searchParams.delete(key);
      }
      history.replaceState(null, "", `${clean.pathname}${clean.search}${clean.hash}`);
    } catch {
      // Ignore history failures (for example sandboxed frames).
    }
  }

  if (serverParam) {
    settings.mode = "remote";
    settings.serverUrl = serverParam.trim().replace(/\/+$/, "");
    if (tokenParam) settings.token = tokenParam;
  } else if (params.get("mode") === "remote" || params.get("mode") === "local") {
    settings.mode = params.get("mode") as "local" | "remote";
  } else if (firstRun && /^https?:$/.test(location.protocol)) {
    // When served by a FreeCode server, default to connecting to it; otherwise stay local/offline.
    const info = await probeServer(location.origin);
    if (info) {
      settings.mode = "remote";
      settings.serverUrl = location.origin;
      remoteInfo = info;
    }
  }
  saveSettings(settings);

  workspace = loadBrowserWorkspace();
  bindEvents();
  renderFilesList();

  // Create the working session before the first refreshSessions(): renderSessionList()
  // compares summaries against the active session id.
  newSession();
  if (settings.mode === "remote") {
    if (!remoteInfo) await refreshRemoteInfo();
    else updateModeUI();
  } else {
    document.body.classList.add("files-hidden");
  }
  await refreshSessions();

  updateModeUI();
  updateComposerUI();
  autoGrowPrompt();
  promptEl.focus();

  if (oauthNotice) {
    openSettings();
    if (oauthNotice.ok) {
      openRouterLoginStatusEl.classList.remove("error");
      openRouterLoginStatusEl.textContent = oauthNotice.text;
      setSettingsError("");
    } else {
      setSettingsError(oauthNotice.text);
    }
  }

  const versionEl = document.getElementById("app-version");
  if (versionEl) versionEl.textContent = `${NAME} v${VERSION}`;

  if (
    "serviceWorker" in navigator &&
    (location.protocol === "https:" ||
      location.hostname === "localhost" ||
      location.hostname === "127.0.0.1")
  ) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Offline support is best-effort; the app works without it.
      });
    });
  }
}

void init().catch((error) => {
  toast(`Failed to start: ${errorText(error)}`, "error");
});
