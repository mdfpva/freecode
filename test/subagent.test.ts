import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, PermissionRequest } from "../src/core/types.ts";
import { runAgent } from "../src/core/agent.ts";
import { createSession } from "../src/core/session.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { createSubagentTool } from "../src/core/tools/subagent.ts";
import { createNodeRuntime } from "../src/node/runtime.ts";
import { startServer } from "../src/node/server.ts";
import { BROWSER_WORKSPACE_CWD, runLocalAgent } from "../src/web/local-agent.ts";
import { DEFAULT_SETTINGS, localModelRef, type WebSettings } from "../src/web/settings.ts";
import {
  makeTempDir,
  readRequestBody,
  removeTempDir,
  ScriptedProvider,
  sseChunk,
  startTestHttpServer,
} from "./helpers.ts";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "SYSTEMROOT",
    "APPDATA",
    "LOCALAPPDATA",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "FREECODE_MODEL",
    "FREECODE_CONFIG",
    "FREECODE_SERVER_TOKEN",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  return { ...env, ...extra };
}

function runCli(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 20_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end();
  });
}

function settingsWith(overrides: Partial<WebSettings>): WebSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

describe("task (subagent) tool", () => {
  it("runs a nested agent in a fresh session with filtered tools and reports the result", async () => {
    const workspace = new MemoryWorkspaceFs();
    const tools = createCoreToolRegistry(workspace, { webFetch: false });
    const provider = new ScriptedProvider([
      // Parent step 1: delegate to a subagent.
      {
        toolCalls: [
          {
            id: "call_task",
            name: "task",
            arguments: JSON.stringify({
              description: "Create notes file",
              prompt: "Write hello.txt with the word child",
            }),
          },
        ],
      },
      // Child step 1: write a file.
      {
        toolCalls: [
          {
            id: "call_child_write",
            name: "write",
            arguments: JSON.stringify({ path: "hello.txt", content: "from child\n" }),
          },
        ],
      },
      // Child step 2: final report.
      { text: "Created hello.txt." },
      // Parent step 2: final answer after reading the report.
      { text: "Parent saw: Created hello.txt." },
    ]);
    const systemPrompt = "Base prompt for tests.";
    tools.register(
      createSubagentTool({
        provider,
        model: "mock/echo",
        systemPrompt,
        tools: () => tools.list(),
      }),
    );
    const session = createSession({ cwd: "/" });
    const events: AgentEvent[] = [];
    const result = await runAgent(
      {
        provider,
        model: "mock/echo",
        systemPrompt,
        tools,
        session,
        autoApprove: true,
        onEvent: (event) => {
          events.push(event);
        },
      },
      "delegate the file creation",
    );

    assert.equal(result.finalText, "Parent saw: Created hello.txt.");
    assert.equal(await workspace.readFile("/hello.txt"), "from child\n");
    assert.equal(provider.requests.length, 4);

    // The parent has the task tool; children never do.
    assert.ok(provider.requests[0]!.tools.some((tool) => tool.name === "task"));
    for (const request of provider.requests.slice(1, 3)) {
      assert.equal(request.tools.some((tool) => tool.name === "task"), false);
    }

    // The child starts from a fresh conversation with the subagent system prompt.
    const childRequest = provider.requests[1]!;
    assert.match(childRequest.system, /## Subagent/);
    assert.match(childRequest.system, /Create notes file/);
    assert.equal(childRequest.messages.length, 1);
    assert.equal(childRequest.messages[0]?.role, "user");
    assert.equal(childRequest.messages[0]?.content, "Write hello.txt with the word child");

    // The parent receives only a compact report, not the child's intermediate messages.
    const parentSecond = provider.requests[3]!;
    const report = parentSecond.messages.find((message) => message.role === "tool");
    assert.equal(report?.toolName, "task");
    assert.match(report?.content ?? "", /^Subagent completed \(1 tool call\)\./);
    assert.match(report?.content ?? "", /Created hello\.txt\./);
    assert.equal(session.messages.some((message) => message.toolName === "write"), false);

    const toolResult = events.find((event) => event.type === "tool-result");
    assert.equal(toolResult?.type, "tool-result");
    if (toolResult?.type === "tool-result") {
      assert.equal(toolResult.result.isError, undefined);
      assert.match(toolResult.result.output, /^Subagent completed \(1 tool call\)\./);
    }
  });

  it("requires task permission, inherits plan mode, and respects abort signals", async () => {
    const workspace = new MemoryWorkspaceFs();

    // Without an approver, task defaults to "ask" and is denied before any child model call.
    const deniedProvider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "t_deny",
            name: "task",
            arguments: JSON.stringify({ description: "Denied task", prompt: "write x" }),
          },
        ],
      },
      { text: "Could not delegate." },
    ]);
    const deniedTools = createCoreToolRegistry(workspace, { webFetch: false });
    deniedTools.register(
      createSubagentTool({
        provider: deniedProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: () => deniedTools.list(),
      }),
    );
    const deniedEvents: AgentEvent[] = [];
    await runAgent(
      {
        provider: deniedProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: deniedTools,
        session: createSession({ cwd: "/" }),
        onEvent: (event) => {
          deniedEvents.push(event);
        },
      },
      "try to delegate",
    );
    const denied = deniedEvents.find((event) => event.type === "permission-denied");
    assert.equal(denied?.type, "permission-denied");
    if (denied?.type === "permission-denied") assert.match(denied.reason, /no interactive approver/);
    assert.equal(deniedProvider.requests.length, 2);

    // Plan mode is inherited: the subagent cannot write even with auto-approve enabled.
    const planProvider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "t_plan",
            name: "task",
            arguments: JSON.stringify({ description: "Plan-only task", prompt: "write blocked.txt" }),
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "c_write",
            name: "write",
            arguments: JSON.stringify({ path: "blocked.txt", content: "nope" }),
          },
        ],
      },
      { text: "Write was blocked by plan mode." },
      { text: "Subagent reported the block." },
    ]);
    const planTools = createCoreToolRegistry(workspace, { webFetch: false });
    planTools.register(
      createSubagentTool({
        provider: planProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: () => planTools.list(),
      }),
    );
    const planResult = await runAgent(
      {
        provider: planProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: planTools,
        session: createSession({ cwd: "/" }),
        autoApprove: true,
        planMode: true,
      },
      "plan the change",
    );
    assert.equal(planResult.finalText, "Subagent reported the block.");
    assert.equal(await workspace.stat("/blocked.txt"), null);
    const childToolMessage = planProvider.requests[2]!.messages.find(
      (message) => message.role === "tool",
    );
    assert.match(childToolMessage?.content ?? "", /Plan mode is active/);
    const parentToolMessage = planProvider.requests[3]!.messages.find(
      (message) => message.role === "tool",
    );
    assert.match(parentToolMessage?.content ?? "", /Write was blocked by plan mode\./);

    // A pre-aborted signal propagates as an AbortError from the task tool.
    const task = planTools.get("task")!;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        task.execute(
          { description: "Aborted task", prompt: "do nothing" },
          { cwd: "/", sessionId: "ses_x", signal: controller.signal },
        ),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );

    // An approver is consulted with the "task" permission kind and can allow it.
    const requestsSeen: PermissionRequest[] = [];
    const approvedProvider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "t_ok",
            name: "task",
            arguments: JSON.stringify({ description: "Approved task", prompt: "say hi" }),
          },
        ],
      },
      { text: "Hi from subagent" },
      { text: "Done." },
    ]);
    const approvedTools = createCoreToolRegistry(workspace, { webFetch: false });
    approvedTools.register(
      createSubagentTool({
        provider: approvedProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: () => approvedTools.list(),
      }),
    );
    const approvedResult = await runAgent(
      {
        provider: approvedProvider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: approvedTools,
        session: createSession({ cwd: "/" }),
        askPermission: async (request) => {
          requestsSeen.push(request);
          return true;
        },
      },
      "ask first",
    );
    assert.equal(approvedResult.finalText, "Done.");
    assert.equal(requestsSeen.length, 1);
    assert.equal(requestsSeen[0]?.kind, "task");
    assert.equal(requestsSeen[0]?.tool, "task");
    assert.equal(requestsSeen[0]?.summary, "Approved task");
  });

  it("reports incomplete subagents when the child hits its step limit", async () => {
    const workspace = new MemoryWorkspaceFs();
    const tools = createCoreToolRegistry(workspace, { webFetch: false });
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "t_limit",
            name: "task",
            arguments: JSON.stringify({ description: "Limited task", prompt: "write a file" }),
          },
        ],
      },
      // Child step 1 only: the child stops after maxSteps = 1 before a final answer.
      {
        toolCalls: [
          {
            id: "c_write",
            name: "write",
            arguments: JSON.stringify({ path: "limited.txt", content: "ok" }),
          },
        ],
      },
      { text: "Parent handled the partial report." },
    ]);
    tools.register(
      createSubagentTool({
        provider,
        model: "mock/echo",
        systemPrompt: "base",
        tools: () => tools.list(),
        maxSteps: 1,
      }),
    );
    const events: AgentEvent[] = [];
    const result = await runAgent(
      {
        provider,
        model: "mock/echo",
        systemPrompt: "base",
        tools,
        session: createSession({ cwd: "/" }),
        autoApprove: true,
        onEvent: (event) => {
          events.push(event);
        },
      },
      "limit test",
    );
    assert.equal(result.finalText, "Parent handled the partial report.");
    assert.equal(await workspace.readFile("/limited.txt"), "ok");
    const toolResult = events.find((event) => event.type === "tool-result");
    assert.equal(toolResult?.type, "tool-result");
    if (toolResult?.type === "tool-result") {
      assert.equal(toolResult.result.isError, true);
      assert.match(toolResult.result.output, /step limit/);
      assert.match(toolResult.result.output, /reaching its step limit \(1 tool call\)/);
    }
  });
});

describe("task tool integration", () => {
  it("is registered on the node runtime and listed by /api/tools", async () => {
    const dir = await makeTempDir();
    const server = await startServer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      config: { model: "mock/echo" },
      env: baseEnv(),
    });
    try {
      const runtime = await createNodeRuntime({
        cwd: dir,
        config: { model: "mock/echo" },
        env: baseEnv({
          FREECODE_CONFIG_DIR: path.join(dir, "config"),
          FREECODE_DATA_DIR: path.join(dir, "data"),
        }),
      });
      try {
        assert.ok(runtime.tools.names().includes("task"));
        assert.match(runtime.systemPrompt, /task/);
        const task = runtime.tools.get("task")!;
        assert.equal(task.permission, "task");
        assert.equal(task.summarize?.({ description: "Inspect parser", prompt: "..." }), "Inspect parser");
      } finally {
        await runtime.close();
      }
      const body = (await fetch(`${server.url}/api/tools`).then((response) => response.json())) as {
        tools: Array<{ name: string; description: string; parameters: { required?: string[] } }>;
      };
      const task = body.tools.find((tool) => tool.name === "task");
      assert.ok(task);
      assert.deepEqual(task.parameters.required, ["description", "prompt"]);
    } finally {
      await server.close();
      await removeTempDir(dir);
    }
  });

  it("runs a subagent from the CLI that calls an MCP tool in the child", async () => {
    const dir = await makeTempDir();
    const project = path.join(dir, "project");
    await fs.mkdir(project, { recursive: true });
    const mcpLog = path.join(dir, "child-mcp.log");
    const seen: Array<{ child: boolean; tools: string[] }> = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        messages?: Array<{ role?: string; content?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const messages = body.messages ?? [];
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      const toolMessages = messages.filter((message) => message.role === "tool");
      const isChild = system.includes("## Subagent");
      seen.push({ child: isChild, tools: (body.tools ?? []).map((tool) => tool.function?.name ?? "") });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (isChild) {
        if (toolMessages.length === 0) {
          res.write(
            sseChunk({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_child_mcp",
                        type: "function",
                        function: {
                          name: "mcp_fake_echo",
                          arguments: JSON.stringify({ text: "from child" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }),
          );
        } else {
          const last = toolMessages[toolMessages.length - 1]?.content ?? "";
          res.write(sseChunk({ choices: [{ delta: { content: `Child saw: ${last}` } }] }));
          res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        }
      } else if (toolMessages.length === 0) {
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_parent_task",
                      type: "function",
                      function: {
                        name: "task",
                        arguments: JSON.stringify({
                          description: "Echo via MCP",
                          prompt: "Call the fake MCP echo tool",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        const last = toolMessages[toolMessages.length - 1]?.content ?? "";
        res.write(sseChunk({ choices: [{ delta: { content: `Parent saw: ${last}` } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const configPath = path.join(dir, "config.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          model: "fake/test-model",
          provider: {
            fake: { type: "openai", baseURL: provider.url, apiKey: "fake-key", models: ["test-model"] },
          },
          mcp: {
            fake: {
              command: process.execPath,
              args: [fixturePath],
              env: { FAKE_MCP_LOG_FILE: mcpLog },
            },
          },
        }),
        "utf8",
      );
      const result = await runCli(
        ["run", "--config", configPath, "--auto", "--json", "delegate to a subagent"],
        {
          cwd: project,
          env: baseEnv({
            HOME: path.join(dir, "home"),
            FREECODE_CONFIG_DIR: path.join(dir, "config-dir"),
            FREECODE_DATA_DIR: path.join(dir, "data-dir"),
          }),
        },
      );
      assert.equal(result.code, 0, result.stderr);
      const events = result.stdout
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AgentEvent);
      const toolCall = events.find((event) => event.type === "tool-call");
      assert.equal(toolCall?.type, "tool-call");
      if (toolCall?.type === "tool-call") assert.equal(toolCall.call.name, "task");
      const toolResult = events.find((event) => event.type === "tool-result");
      assert.equal(toolResult?.type, "tool-result");
      if (toolResult?.type === "tool-result") {
        assert.equal(toolResult.result.isError, undefined);
        assert.match(toolResult.result.output, /^Subagent completed \(1 tool call\)\./);
        assert.match(toolResult.result.output, /Child saw: echo:from child/);
      }
      const done = events[events.length - 1];
      assert.equal(done?.type, "done");
      if (done?.type === "done") {
        assert.match(done.finalText, /^Parent saw: Subagent completed \(1 tool call\)\./);
        assert.match(done.finalText, /Child saw: echo:from child/);
      }
      // Only the parent events are streamed; the child's MCP call happened in between.
      assert.equal(events.filter((event) => event.type === "tool-call").length, 1);
      assert.equal(seen.length, 4);
      assert.deepEqual(seen.map((entry) => entry.child), [false, true, true, false]);
      assert.equal(seen[0]?.tools.includes("task"), true);
      assert.equal(seen[1]?.tools.includes("task"), false);
      assert.equal(seen[1]?.tools.includes("mcp_fake_echo"), true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const log = await fs.readFile(mcpLog, "utf8");
      assert.match(log, /"method":"tools\/call"/);
      assert.match(log, /"event":"close"/);
    } finally {
      await provider.close();
      await removeTempDir(dir);
    }
  });

  it("runs a subagent in browser local mode against the virtual workspace", async () => {
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        messages?: Array<{ role?: string; content?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const messages = body.messages ?? [];
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      const toolMessages = messages.filter((message) => message.role === "tool");
      const isChild = system.includes("## Subagent");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (isChild) {
        if (toolMessages.length === 0) {
          res.write(
            sseChunk({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_local_child_write",
                        type: "function",
                        function: {
                          name: "write",
                          arguments: JSON.stringify({
                            path: "sub/note.md",
                            content: "from local child\n",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }),
          );
        } else {
          res.write(
            sseChunk({ choices: [{ delta: { content: "Local child wrote the file." } }] }),
          );
          res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        }
      } else if (toolMessages.length === 0) {
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_local_parent_task",
                      type: "function",
                      function: {
                        name: "task",
                        arguments: JSON.stringify({
                          description: "Local subagent",
                          prompt: "Write sub/note.md",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        const last = toolMessages[toolMessages.length - 1]?.content ?? "";
        res.write(sseChunk({ choices: [{ delta: { content: `Local parent: ${last}` } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const settings = settingsWith({
        providerId: "custom-openai",
        providerType: "openai",
        modelId: "local-model",
        baseURL: provider.url,
        apiKey: "fake-key",
        autoApprove: true,
      });
      const workspace = new MemoryWorkspaceFs();
      const session = createSession({
        cwd: BROWSER_WORKSPACE_CWD,
        model: localModelRef(settings),
      });
      const events: AgentEvent[] = [];
      const result = await runLocalAgent({
        settings,
        workspace,
        session,
        prompt: "delegate in the browser",
        onEvent: (event) => {
          events.push(event);
        },
        saveSession: async () => undefined,
      });
      assert.match(result.finalText, /^Local parent: Subagent completed \(1 tool call\)\./);
      assert.match(result.finalText, /Local child wrote the file\./);
      assert.equal(await workspace.readFile("/sub/note.md"), "from local child\n");
      assert.equal(events.filter((event) => event.type === "tool-call").length, 1);
      const toolResult = events.find((event) => event.type === "tool-result");
      assert.equal(toolResult?.type, "tool-result");
      if (toolResult?.type === "tool-result") {
        assert.equal(toolResult.result.isError, undefined);
        assert.match(toolResult.result.output, /Local child wrote the file\./);
      }
      // The local model is listed as a tool; the subagent never sees "task".
      assert.equal(session.messages.some((message) => message.toolName === "write"), false);
    } finally {
      await provider.close();
    }
  });
});
