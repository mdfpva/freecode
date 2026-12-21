import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAgent, type AgentRunOptions } from "../src/core/agent.ts";
import { MockProvider } from "../src/core/provider/mock.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { createSession } from "../src/core/session.ts";
import type { AgentEvent, PermissionRequest, Session, Tool, ToolResult } from "../src/core/types.ts";
import { abortableDelay, ScriptedProvider } from "./helpers.ts";

function baseOptions(overrides: Partial<AgentRunOptions> = {}): {
  options: AgentRunOptions;
  events: AgentEvent[];
  saved: Session[];
  fs: MemoryWorkspaceFs;
} {
  const fs = new MemoryWorkspaceFs({ "/a.txt": "hello\n" });
  const tools = createCoreToolRegistry(fs, { webFetch: false });
  const events: AgentEvent[] = [];
  const saved: Session[] = [];
  const session = createSession({ cwd: "/", model: "scripted/model" });
  const options: AgentRunOptions = {
    provider: new MockProvider("mock"),
    model: "mock/echo",
    systemPrompt: "system",
    tools,
    session,
    onEvent: (event) => {
      events.push(event);
    },
    saveSession: async (updated) => {
      saved.push(structuredClone(updated));
    },
    ...overrides,
  };
  return { options, events, saved, fs };
}

describe("runAgent with the mock provider", () => {
  it("streams a reply, updates the session, and emits events in order", async () => {
    const { options, events, saved } = baseOptions();
    const result = await runAgent(options, "hello world");

    assert.equal(result.finalText, "Mock response: hello world");
    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.session, options.session);
    assert.equal(result.session.title, "hello world");
    assert.equal(result.session.model, "mock/echo");
    assert.equal(result.session.provider, "mock");
    assert.deepEqual(
      result.session.messages.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(result.session.messages[1]?.content, "Mock response: hello world");
    assert.ok(saved.length >= 2);
    assert.deepEqual(
      events.map((event) => event.type),
      ["user-message", "step-start", "text-delta", "assistant-message", "step-finish", "done"],
    );
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.stoppedReason, "completed");
      assert.equal(done.finalText, "Mock response: hello world");
    }
  });

  it("rejects empty prompts", async () => {
    const { options } = baseOptions();
    await assert.rejects(() => runAgent(options, "   "), /Prompt must not be empty/);
  });

  it("ignores exceptions thrown by UI event handlers", async () => {
    const { options } = baseOptions({
      onEvent: () => {
        throw new Error("ui boom");
      },
    });
    const result = await runAgent(options, "still works");
    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.finalText, "Mock response: still works");
  });
});

describe("runAgent tool loop", () => {
  it("executes tool calls and feeds results back to the provider", async () => {
    const provider = new ScriptedProvider([
      {
        text: "Let me check.",
        toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"a.txt"}' }],
      },
      { text: "The file says hello." },
    ]);
    const { options, events, fs } = baseOptions({ provider });

    const result = await runAgent(options, "read a.txt");

    assert.equal(result.finalText, "The file says hello.");
    assert.equal(result.stoppedReason, "completed");
    assert.equal(provider.requests.length, 2);
    // Providers receive the bare model ID; the session keeps the provider-qualified ref.
    assert.equal(provider.requests[0]?.model, "echo");
    assert.equal(provider.requests[1]?.model, "echo");
    assert.equal(result.session.model, "mock/echo");
    assert.equal(result.session.provider, "mock");
    assert.deepEqual(
      result.session.messages.map((message) => message.role),
      ["user", "assistant", "tool", "assistant"],
    );
    const toolMessage = result.session.messages[2]!;
    assert.equal(toolMessage.toolName, "read");
    assert.equal(toolMessage.toolCallId, "call_1");
    assert.equal(toolMessage.content, "1| hello");
    assert.equal(toolMessage.isError, undefined);

    const secondRequest = provider.requests[1]!;
    assert.deepEqual(
      secondRequest.messages.map((message) => message.role),
      ["user", "assistant", "tool"],
    );
    assert.deepEqual(secondRequest.messages[1]?.toolCalls, [
      { id: "call_1", name: "read", arguments: '{"path":"a.txt"}' },
    ]);
    assert.equal(secondRequest.messages[2]?.toolCallId, "call_1");
    assert.ok(secondRequest.tools.some((tool) => tool.name === "edit"));
    assert.equal(fs.listAllFiles().length, 1);

    const types = events.map((event) => event.type);
    assert.deepEqual(types, [
      "user-message",
      "step-start",
      "text-delta",
      "assistant-message",
      "tool-call",
      "tool-result",
      "step-finish",
      "step-start",
      "text-delta",
      "assistant-message",
      "step-finish",
      "done",
    ]);
    const toolCallEvent = events.find((event) => event.type === "tool-call");
    assert.equal(toolCallEvent?.type, "tool-call");
    if (toolCallEvent?.type === "tool-call") {
      assert.equal(toolCallEvent.summary, "a.txt");
    }
  });

  it("handles unknown tools, invalid arguments, and tools that throw", async () => {
    const explodingTool: Tool = {
      definition: {
        name: "explode",
        description: "Always throws",
        parameters: { type: "object", properties: {} },
      },
      permission: "read",
      async execute(): Promise<ToolResult> {
        throw new Error("kaboom");
      },
    };
    const fs = new MemoryWorkspaceFs();
    const tools = [...createCoreToolRegistry(fs, { webFetch: false }).list(), explodingTool];
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "c1", name: "missing_tool", arguments: "{}" },
          { id: "c2", name: "read", arguments: "{not json" },
          { id: "c3", name: "explode", arguments: "{}" },
        ],
      },
      { text: "Recovered." },
    ]);
    const { options } = baseOptions({ provider, tools });
    const result = await runAgent(options, "try things");

    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.finalText, "Recovered.");
    const toolMessages = result.session.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 3);
    assert.match(toolMessages[0]!.content, /Unknown tool: missing_tool/);
    assert.match(toolMessages[1]!.content, /Invalid arguments for tool "read"/);
    assert.match(toolMessages[2]!.content, /Tool error: kaboom/);
    for (const message of toolMessages) assert.equal(message.isError, true);
  });
});

describe("runAgent permissions", () => {
  const writeCall = {
    id: "call_w",
    name: "write",
    arguments: '{"path":"out.txt","content":"written"}',
  };

  it("denies ask-level tools when no approver is available", async () => {
    const provider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "done" }]);
    const { options, events, fs } = baseOptions({ provider });
    const result = await runAgent(options, "write a file");

    assert.equal(fs.listAllFiles().includes("/out.txt"), false);
    const toolMessage = result.session.messages.find((message) => message.role === "tool")!;
    assert.equal(toolMessage.isError, true);
    assert.match(toolMessage.content, /Permission required but no interactive approver.*--auto/);
    const denied = events.find((event) => event.type === "permission-denied");
    assert.equal(denied?.type, "permission-denied");
    assert.equal(events.some((event) => event.type === "tool-result" && event.result.isError === true), true);
  });

  it("asks an approver and respects approval or rejection", async () => {
    const requests: PermissionRequest[] = [];
    let allow = false;
    const provider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "after denial" }]);
    const { options, fs } = baseOptions({
      provider,
      askPermission: async (request) => {
        requests.push(request);
        return allow;
      },
    });
    const denied = await runAgent(options, "write it");
    assert.equal(requests.length, 1);
    assert.deepEqual(
      { kind: requests[0]!.kind, tool: requests[0]!.tool, summary: requests[0]!.summary },
      { kind: "edit", tool: "write", summary: "out.txt" },
    );
    assert.equal(requests[0]!.args.content, "written");
    assert.equal(fs.listAllFiles().includes("/out.txt"), false);
    assert.match(
      denied.session.messages.find((message) => message.role === "tool")!.content,
      /Permission denied by user/,
    );

    allow = true;
    const provider2 = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "after approval" }]);
    const second = baseOptions({ provider: provider2, askPermission: async () => allow });
    const approved = await runAgent(second.options, "write it");
    assert.equal(second.fs.listAllFiles().includes("/out.txt"), true);
    assert.equal(second.fs.snapshot()["/out.txt"], "written");
    assert.equal(approved.finalText, "after approval");
    const toolMessage = approved.session.messages.find((message) => message.role === "tool")!;
    assert.equal(toolMessage.isError, undefined);
    assert.match(toolMessage.content, /Wrote 7 bytes to out\.txt/);
  });

  it("treats a throwing approver as a denial", async () => {
    const provider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "ok" }]);
    const { options, fs } = baseOptions({
      provider,
      askPermission: async () => {
        throw new Error("prompt failed");
      },
    });
    const result = await runAgent(options, "write it");
    assert.equal(fs.listAllFiles().includes("/out.txt"), false);
    assert.match(
      result.session.messages.find((message) => message.role === "tool")!.content,
      /Permission denied by user/,
    );
  });

  it("auto-approves ask rules but never overrides explicit deny rules", async () => {
    let asked = 0;
    const provider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "ok" }]);
    const auto = baseOptions({
      provider,
      autoApprove: true,
      askPermission: async () => {
        asked++;
        return false;
      },
    });
    await runAgent(auto.options, "write it");
    assert.equal(asked, 0);
    assert.equal(auto.fs.snapshot()["/out.txt"], "written");

    const deniedProvider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "ok" }]);
    const deniedBase = baseOptions({ provider: deniedProvider, autoApprove: true });
    const denied = await runAgent(
      { ...deniedBase.options, permission: { edit: "deny" } },
      "write it",
    );
    assert.equal(deniedBase.fs.listAllFiles().includes("/out.txt"), false);
    assert.match(
      denied.session.messages.find((message) => message.role === "tool")!.content,
      /Denied by permission configuration/,
    );
  });

  it("blocks edits and bash in plan mode even with auto-approve", async () => {
    const provider = new ScriptedProvider([{ toolCalls: [writeCall] }, { text: "planned" }]);
    const { options, events, fs } = baseOptions({
      provider,
      autoApprove: true,
      planMode: true,
      askPermission: async () => true,
    });
    const result = await runAgent(options, "make a plan");
    assert.equal(fs.listAllFiles().includes("/out.txt"), false);
    assert.equal(result.finalText, "planned");
    const denied = events.find((event) => event.type === "permission-denied");
    assert.equal(denied?.type, "permission-denied");
    if (denied?.type === "permission-denied") {
      assert.match(denied.reason, /Plan mode is active/);
    }
  });
});

describe("runAgent limits and aborts", () => {
  it("stops after maxSteps tool rounds", async () => {
    const readCall = { id: "r", name: "read", arguments: '{"path":"a.txt"}' };
    const provider = new ScriptedProvider([
      { toolCalls: [readCall] },
      { toolCalls: [readCall] },
      { toolCalls: [readCall] },
    ]);
    const { options, events } = baseOptions({ provider, maxSteps: 2 });
    const result = await runAgent(options, "loop forever");
    assert.equal(result.stoppedReason, "max_steps");
    assert.equal(provider.requests.length, 2);
    assert.equal(result.session.messages.filter((message) => message.role === "tool").length, 2);
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") assert.equal(done.stoppedReason, "max_steps");
  });

  it("rejects when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { options } = baseOptions({ signal: controller.signal });
    await assert.rejects(
      () => runAgent(options, "never"),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
  });

  it("returns an aborted result when aborted during streaming", async () => {
    const controller = new AbortController();
    const provider = new ScriptedProvider([
      {
        beforeYield: async (_request, signal) => {
          setTimeout(() => controller.abort(), 20);
          await abortableDelay(1000, signal);
        },
        text: "unreachable",
      },
    ]);
    const { options, events } = baseOptions({ provider, signal: controller.signal });
    const result = await runAgent(options, "cancel me");
    assert.equal(result.stoppedReason, "aborted");
    assert.equal(result.finalText, "");
    assert.deepEqual(
      result.session.messages.map((message) => message.role),
      ["user"],
    );
    assert.equal(events.some((event) => event.type === "error" && event.message === "Aborted"), true);
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") assert.equal(done.stoppedReason, "aborted");
  });

  it("stops the loop when a tool is aborted", async () => {
    const controller = new AbortController();
    const slowTool: Tool = {
      definition: {
        name: "slow",
        description: "Waits until aborted",
        parameters: { type: "object", properties: {} },
      },
      permission: "read",
      async execute(_args, context) {
        try {
          await abortableDelay(1000, context.signal);
          return { output: "finished" };
        } catch {
          return { output: "Command aborted", isError: true };
        }
      },
    };
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "s1", name: "slow", arguments: "{}" }] },
      { text: "should not be requested" },
    ]);
    const fs = new MemoryWorkspaceFs();
    const { options } = baseOptions({ provider, tools: [slowTool], signal: controller.signal });
    void fs;
    setTimeout(() => controller.abort(), 25);
    const result = await runAgent(options, "run slow tool");
    assert.equal(result.stoppedReason, "aborted");
    assert.equal(provider.requests.length, 1);
    assert.equal(
      result.session.messages.some((message) => message.role === "tool" && message.isError),
      true,
    );
  });
});
