export type PermissionAction = "ask" | "allow" | "deny";
export type PermissionKind = "read" | "edit" | "bash" | "webfetch" | "mcp" | "task";

export interface PermissionConfig {
  [toolOrKind: string]: PermissionAction | undefined;
}

export type ProviderType = "openai" | "anthropic" | "mock";

export interface ToolPropertySchema {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  enum?: (string | number)[];
  items?: ToolPropertySchema;
  properties?: Record<string, ToolPropertySchema>;
  required?: string[];
  default?: unknown;
}

export interface ToolParametersSchema {
  type: "object";
  properties: Record<string, ToolPropertySchema>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParametersSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
}

export interface ToolContext {
  cwd: string;
  sessionId: string;
  signal?: AbortSignal;
  /** Effective run options inherited from the parent agent run (used by composite tools such as task). */
  autoApprove?: boolean;
  planMode?: boolean;
  askPermission?: (request: PermissionRequest) => Promise<boolean>;
}

export interface Tool {
  definition: ToolDefinition;
  permission: PermissionKind;
  summarize?: (args: Record<string, unknown>) => string;
  execute(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export type MessageRole = "user" | "assistant" | "tool";

export interface ChatMessage {
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface ProviderStreamRequest {
  model: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export type ProviderStreamEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; finishReason?: string; usage?: Usage };

export interface Provider {
  readonly id: string;
  stream(request: ProviderStreamRequest): AsyncIterable<ProviderStreamEvent>;
}

export interface PermissionRequest {
  kind: PermissionKind;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  sessionId: string;
}

export interface AgentEventMap {
  "user-message": { message: ChatMessage };
  "step-start": { step: number };
  "text-delta": { text: string; step: number };
  "assistant-message": { message: ChatMessage; step: number };
  "tool-call": { call: ToolCall; summary: string; step: number };
  "permission-denied": { call: ToolCall; summary: string; step: number; reason: string };
  "tool-result": { call: ToolCall; result: ToolResult; step: number };
  "compaction": { removedMessages: number; keptMessages: number; summary: string };
  "step-finish": { step: number; finishReason?: string; usage?: Usage };
  "error": { message: string };
  "done": { session: Session; finalText: string; stoppedReason: StoppedReason };
}

export type AgentEventType = keyof AgentEventMap;
export type AgentEvent = {
  [K in AgentEventType]: { type: K } & AgentEventMap[K];
}[AgentEventType];

export type StoppedReason = "completed" | "max_steps" | "aborted";

export interface Session {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  provider?: string;
  messages: ChatMessage[];
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  provider?: string;
  messageCount: number;
}

export interface SessionStore {
  create(input?: { cwd?: string; model?: string; title?: string }): Promise<Session>;
  load(id: string): Promise<Session | null>;
  save(session: Session): Promise<void>;
  list(): Promise<SessionSummary[]>;
  /** Summaries of sessions matching a case-insensitive text query (empty query = all). */
  search(query: string): Promise<SessionSummary[]>;
  delete(id: string): Promise<boolean>;
  latest(cwd?: string): Promise<Session | null>;
}

export interface InstructionFile {
  path: string;
  content: string;
}
