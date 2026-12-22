import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "../src/core/provider/anthropic.ts";
import { OpenAIProvider } from "../src/core/provider/openai.ts";
import { ProviderError } from "../src/core/provider/errors.ts";
import { KeyPoolProvider, createProvider, isKeyRotationError } from "../src/core/provider/index.ts";
import { resolveProviderConfig } from "../src/core/config.ts";
import type { Provider } from "../src/core/types.ts";
import { runAgent } from "../src/core/agent.ts";
import { createSession } from "../src/core/session.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import type { ChatMessage, ToolDefinition } from "../src/core/types.ts";
import {
  collect,
  readRequestBody,
  sseChunk,
  startTestHttpServer,
  type TestHttpServer,
} from "./helpers.ts";

const tools: ToolDefinition[] = [
  {
    name: "read",
    description: "Read a file",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

const history: ChatMessage[] = [
  { role: "user", content: "hi" },
  {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name: "read", arguments: '{"path":"a.ts"}' }],
  },
  { role: "tool", toolName: "read", toolCallId: "call_1", content: "file body" },
  { role: "user", content: "next" },
];

describe("OpenAIProvider", () => {
  it("streams text and assembles tool calls, mapping requests correctly", async () => {
    let captured: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
    const server = await startTestHttpServer(async (req, res) => {
      captured.url = req.url;
      captured.headers = new Headers(
        Object.entries(req.headers).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, Array.isArray(value) ? value.join(",") : value]],
        ),
      );
      captured.body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseChunk({ choices: [{ delta: { role: "assistant" } }] }));
      res.write(sseChunk({ choices: [{ delta: { content: "Hel" } }] }));
      res.write(sseChunk({ choices: [{ delta: { content: "lo" } }] }));
      res.write(
        sseChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_a", type: "function", function: { name: "read", arguments: '{"pa' } },
                ],
              },
            },
          ],
        }),
      );
      res.write(
        sseChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: 'th":"a.ts"}' } },
                  { index: 1, id: "call_b", function: { name: "grep", arguments: '{"pattern":"x"}' } },
                ],
              },
            },
          ],
        }),
      );
      res.write(
        sseChunk({
          choices: [{ delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        }),
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const provider = new OpenAIProvider({
        id: "openai",
        baseURL: `${server.url}/v1/`,
        apiKey: "sk-test",
        headers: { "x-extra": "yes" },
      });
      const events = await collect(
        provider.stream({
          model: "gpt-test",
          system: "You are helpful.",
          messages: history,
          tools,
          maxTokens: 123,
        }),
      );
      assert.deepEqual(events, [
        { type: "text", text: "Hel" },
        { type: "text", text: "lo" },
        {
          type: "tool_call",
          call: { id: "call_a", name: "read", arguments: '{"path":"a.ts"}' },
        },
        {
          type: "tool_call",
          call: { id: "call_b", name: "grep", arguments: '{"pattern":"x"}' },
        },
        { type: "done", finishReason: "tool_calls", usage: { inputTokens: 11, outputTokens: 7 } },
      ]);

      assert.equal(captured.url, "/v1/chat/completions");
      assert.equal(captured.headers?.get("authorization"), "Bearer sk-test");
      assert.equal(captured.headers?.get("content-type"), "application/json");
      assert.equal(captured.headers?.get("x-extra"), "yes");
      assert.equal(captured.body?.model, "gpt-test");
      assert.equal(captured.body?.stream, true);
      assert.equal(captured.body?.max_tokens, 123);
      assert.deepEqual(captured.body?.messages, [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "file body" },
        { role: "user", content: "next" },
      ]);
      assert.deepEqual(captured.body?.tools, [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: tools[0]!.parameters,
          },
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it("handles non-streaming JSON responses", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "Hi there",
                tool_calls: [
                  { id: "call_json", function: { name: "glob", arguments: '{"pattern":"*.ts"}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 4 },
        }),
      );
    });
    try {
      const provider = new OpenAIProvider({ id: "openai", baseURL: server.url });
      const events = await collect(
        provider.stream({ model: "m", system: "", messages: [{ role: "user", content: "x" }], tools: [] }),
      );
      assert.deepEqual(events, [
        { type: "text", text: "Hi there" },
        { type: "tool_call", call: { id: "call_json", name: "glob", arguments: '{"pattern":"*.ts"}' } },
        { type: "done", finishReason: "tool_calls", usage: { inputTokens: 3, outputTokens: 4 } },
      ]);
    } finally {
      await server.close();
    }
  });

  it("surfaces HTTP errors with status and body details", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Incorrect API key" } }));
    });
    try {
      const provider = new OpenAIProvider({ id: "openai", baseURL: server.url, apiKey: "bad" });
      await assert.rejects(
        () =>
          collect(
            provider.stream({ model: "m", system: "", messages: [{ role: "user", content: "x" }], tools: [] }),
          ),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.status, 401);
          assert.match(error.message, /openai API error \(401\): .*Incorrect API key/);
          return true;
        },
      );
    } finally {
      await server.close();
    }
  });

  it("surfaces in-stream error chunks and invalid chunks", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseChunk({ error: { message: "overloaded" } }));
      res.end();
    });
    try {
      const provider = new OpenAIProvider({ id: "openai", baseURL: server.url });
      await assert.rejects(
        () =>
          collect(
            provider.stream({ model: "m", system: "", messages: [{ role: "user", content: "x" }], tools: [] }),
          ),
        /overloaded/,
      );
    } finally {
      await server.close();
    }
  });

  it("honors AbortSignal", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      const timer = setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseChunk({ choices: [{ delta: { content: "late" } }] }));
      }, 5000);
      res.on("close", () => clearTimeout(timer));
    });
    try {
      const provider = new OpenAIProvider({ id: "openai", baseURL: server.url });
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () =>
          collect(
            provider.stream({
              model: "m",
              system: "",
              messages: [{ role: "user", content: "x" }],
              tools: [],
              signal: controller.signal,
            }),
          ),
        (error: unknown) => error instanceof Error && error.name === "AbortError",
      );
      const live = new AbortController();
      setTimeout(() => live.abort(), 40);
      await assert.rejects(
        () =>
          collect(
            provider.stream({
              model: "m",
              system: "",
              messages: [{ role: "user", content: "x" }],
              tools: [],
              signal: live.signal,
            }),
          ),
        (error: unknown) => error instanceof Error && error.name === "AbortError",
      );
    } finally {
      await server.close();
    }
  });
});

describe("AnthropicProvider", () => {
  it("streams text and tool_use blocks, mapping requests correctly", async () => {
    let captured: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
    const server = await startTestHttpServer(async (req, res) => {
      captured.url = req.url;
      captured.headers = new Headers(
        Object.entries(req.headers).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, Array.isArray(value) ? value.join(",") : value]],
        ),
      );
      captured.body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: string, payload: unknown): void => {
        res.write(`event: ${event}\n${sseChunk(payload)}`);
      };
      send("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 20, output_tokens: 1 } },
      });
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      send("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hello" },
      });
      send("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "!" },
      });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "write", input: {} },
      });
      send("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"path":"b.ts",' },
      });
      send("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '"content":"x"}' },
      });
      send("content_block_stop", { type: "content_block_stop", index: 1 });
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 15 },
      });
      send("message_stop", { type: "message_stop" });
      res.end();
    });
    try {
      const provider = new AnthropicProvider({
        id: "anthropic",
        baseURL: server.url,
        apiKey: "sk-ant-test",
        headers: { "x-extra": "yes" },
      });
      const events = await collect(
        provider.stream({
          model: "claude-test",
          system: "Be brief.",
          messages: history,
          tools,
          maxTokens: 512,
        }),
      );
      assert.deepEqual(events, [
        { type: "text", text: "Hello" },
        { type: "text", text: "!" },
        {
          type: "tool_call",
          call: { id: "toolu_1", name: "write", arguments: '{"path":"b.ts","content":"x"}' },
        },
        { type: "done", finishReason: "tool_use", usage: { inputTokens: 20, outputTokens: 15 } },
      ]);

      assert.equal(captured.url, "/v1/messages");
      assert.equal(captured.headers?.get("x-api-key"), "sk-ant-test");
      assert.equal(captured.headers?.get("anthropic-version"), "2023-06-01");
      assert.equal(captured.headers?.get("anthropic-dangerous-direct-browser-access"), "true");
      assert.equal(captured.headers?.get("x-extra"), "yes");
      assert.equal(captured.body?.model, "claude-test");
      assert.equal(captured.body?.max_tokens, 512);
      assert.equal(captured.body?.system, "Be brief.");
      assert.equal(captured.body?.stream, true);
      assert.deepEqual(captured.body?.tools, [
        {
          name: "read",
          description: "Read a file",
          input_schema: tools[0]!.parameters,
        },
      ]);
      assert.deepEqual(captured.body?.messages, [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "call_1", name: "read", input: { path: "a.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_1", content: "file body", is_error: false },
            { type: "text", text: "next" },
          ],
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it("handles non-streaming JSON responses and default max_tokens", async () => {
    let body: Record<string, unknown> = {};
    const server = await startTestHttpServer(async (req, res) => {
      body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          content: [
            { type: "text", text: "Answer" },
            { type: "tool_use", id: "toolu_json", name: "read", input: { path: "x.ts" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 5, output_tokens: 6 },
        }),
      );
    });
    try {
      const provider = new AnthropicProvider({ id: "anthropic", baseURL: server.url });
      const events = await collect(
        provider.stream({
          model: "claude",
          system: "",
          messages: [{ role: "user", content: "hello" }],
          tools: [],
        }),
      );
      assert.equal(body.max_tokens, 8192);
      assert.equal(body.system, undefined);
      assert.deepEqual(events, [
        { type: "text", text: "Answer" },
        { type: "tool_call", call: { id: "toolu_json", name: "read", arguments: '{"path":"x.ts"}' } },
        { type: "done", finishReason: "tool_use", usage: { inputTokens: 5, outputTokens: 6 } },
      ]);
    } finally {
      await server.close();
    }
  });

  it("emits tool calls whose input arrives fully in content_block_start", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (payload: unknown): void => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      send({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_full", name: "read", input: { path: "z.ts" } },
      });
      send({ type: "content_block_stop", index: 0 });
      res.end();
    });
    try {
      const provider = new AnthropicProvider({ id: "anthropic", baseURL: server.url });
      const events = await collect(
        provider.stream({ model: "c", system: "", messages: [{ role: "user", content: "x" }], tools: [] }),
      );
      assert.deepEqual(events[0], {
        type: "tool_call",
        call: { id: "toolu_full", name: "read", arguments: '{"path":"z.ts"}' },
      });
      assert.equal(events[1]?.type, "done");
    } finally {
      await server.close();
    }
  });

  it("reports API errors and stream error events", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      const raw = await readRequestBody(req);
      if (raw.includes("stream-error")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: error\n${sseChunk({ type: "error", error: { message: "rate limited" } })}`);
        res.end();
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad request body" } }));
    });
    try {
      const provider = new AnthropicProvider({ id: "anthropic", baseURL: server.url });
      await assert.rejects(
        () =>
          collect(
            provider.stream({ model: "c", system: "", messages: [{ role: "user", content: "x" }], tools: [] }),
          ),
        (error: unknown) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.status, 400);
          assert.match(error.message, /anthropic API error \(400\): .*bad request body/);
          return true;
        },
      );
      await assert.rejects(
        () =>
          collect(
            provider.stream({
              model: "c",
              system: "",
              messages: [{ role: "user", content: "stream-error" }],
              tools: [],
            }),
          ),
        /rate limited/,
      );
    } finally {
      await server.close();
    }
  });

  it("aborts mid-stream when the signal fires", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        sseChunk({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "start" },
        }),
      );
      const timer = setTimeout(() => {
        res.write(sseChunk({ type: "content_block_start", index: 1, content_block: { type: "text", text: "late" } }));
        res.end();
      }, 5000);
      res.on("close", () => clearTimeout(timer));
    });
    try {
      const provider = new AnthropicProvider({ id: "anthropic", baseURL: server.url });
      const controller = new AbortController();
      const iterator = provider
        .stream({
          model: "c",
          system: "",
          messages: [{ role: "user", content: "x" }],
          tools: [],
          signal: controller.signal,
        })
        [Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.deepEqual(first.value, { type: "text", text: "start" });
      const abortTimer = setTimeout(() => controller.abort(), 20);
      const started = Date.now();
      try {
        await assert.rejects(
          async () => {
            for (let i = 0; i < 100; i++) {
              const result = await iterator.next();
              if (result.done) break;
            }
          },
          (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.ok(Date.now() - started < 2000, "abort should interrupt a pending stream read");
    } finally {
      await server.close();
    }
  });
});


describe("multi-account key rotation", () => {
  it("rotates to the next account before yielding events and preserves agent context", async () => {
    const requests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    let keyACalls = 0;
    const server = await startTestHttpServer(async (req, res) => {
      const raw = await readRequestBody(req);
      const body = JSON.parse(raw) as Record<string, unknown>;
      const auth = req.headers.authorization;
      requests.push({ auth, body });
      if (auth === "Bearer key-a") {
        keyACalls++;
        if (keyACalls === 1) {
          // First agent step succeeds and asks for a tool call.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            sseChunk({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_read",
                        type: "function",
                        function: { name: "read", arguments: '{"path":"/a.txt"}' },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "insufficient credits" } }));
        return;
      }
      if (auth === "Bearer key-b") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sseChunk({ choices: [{ delta: { content: "finished with backup key" } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unknown key" } }));
    });
    try {
      const resolved = resolveProviderConfig(
        {
          provider: {
            relay: {
              type: "openai",
              baseURL: server.url,
              apiKey: "key-a",
              accounts: [{ label: "backup", apiKey: "key-b" }],
            },
          },
        },
        "relay",
        {},
      );
      let switched: { from: number; to: number; status?: number } | undefined;
      const provider = createProvider(resolved, {
        onAccountSwitch: (info) => {
          switched = { from: info.from, to: info.to, status: info.error.status };
        },
      });
      assert.ok(provider instanceof KeyPoolProvider);
      assert.equal(provider.accounts.length, 2);
      assert.equal(provider.accounts[1]?.label, "backup");

      const workspace = new MemoryWorkspaceFs({ "/a.txt": "hello from the workspace" });
      const tools = createCoreToolRegistry(workspace, { webFetch: false });
      const session = createSession({ cwd: "/", model: "relay/test-model" });
      const result = await runAgent(
        {
          provider,
          model: "relay/test-model",
          systemPrompt: "system",
          tools,
          session,
          maxSteps: 4,
        },
        "read /a.txt",
      );

      assert.equal(result.stoppedReason, "completed");
      assert.equal(result.finalText, "finished with backup key");
      assert.deepEqual(
        requests.map((request) => request.auth),
        ["Bearer key-a", "Bearer key-a", "Bearer key-b"],
      );
      // The retried request after the 402 carries the full conversation, including the tool result.
      const retried = requests[2]!;
      assert.deepEqual(retried.body.messages, requests[1]!.body.messages);
      const messages = retried.body.messages as Array<{ role: string; content?: unknown }>;
      assert.equal(messages.some((message) => message.role === "user" && message.content === "read /a.txt"), true);
      assert.equal(
        messages.some((message) => message.role === "tool" && String(message.content).includes("hello from the workspace")),
        true,
      );
      assert.deepEqual(switched, { from: 0, to: 1, status: 402 });
      assert.equal(provider.activeAccountIndex, 1);
      assert.equal(provider.accountAvailability()[0]?.unavailableUntil, Number.POSITIVE_INFINITY);
      assert.deepEqual(
        result.session.messages.map((message) => message.role),
        ["user", "assistant", "tool", "assistant"],
      );

      // Subsequent requests start on the healthy account without touching the exhausted one.
      const next = await collect(
        provider.stream({
          model: "test-model",
          system: "",
          messages: [{ role: "user", content: "next" }],
          tools: [],
        }),
      );
      assert.equal(next[0]?.type, "text");
      assert.equal(requests[3]?.auth, "Bearer key-b");
      assert.equal(provider.accountAvailability()[0]?.unavailableUntil, Number.POSITIVE_INFINITY);
    } finally {
      await server.close();
    }
  });

  it("does not retry after partial output and reports errors when every account fails", async () => {
    const request = {
      model: "m",
      system: "",
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
    };
    let secondCalls = 0;
    const partialThenError: Provider = {
      id: "partial",
      async *stream() {
        yield { type: "text" as const, text: "partial" };
        throw new ProviderError("quota exhausted mid-stream", 402);
      },
    };
    const backup: Provider = {
      id: "backup",
      async *stream() {
        secondCalls++;
        yield { type: "text" as const, text: "should not be used" };
        yield { type: "done" as const };
      },
    };
    const partialPool = new KeyPoolProvider({
      id: "relay",
      accounts: [
        { label: "primary", provider: partialThenError },
        { label: "backup", provider: backup },
      ],
    });
    const seen: unknown[] = [];
    await assert.rejects(
      async () => {
        for await (const event of partialPool.stream(request)) seen.push(event);
      },
      /quota exhausted mid-stream/,
    );
    assert.deepEqual(seen, [{ type: "text", text: "partial" }]);
    assert.equal(secondCalls, 0);

    let now = 1_000;
    let primaryCalls = 0;
    let backupCalls = 0;
    const rateLimited: Provider = {
      id: "primary",
      async *stream() {
        primaryCalls++;
        if (primaryCalls === 1) throw new ProviderError("rate limit", 429);
        yield { type: "text" as const, text: "recovered" };
        yield { type: "done" as const };
      },
    };
    const alsoLimited: Provider = {
      id: "backup",
      async *stream() {
        backupCalls++;
        throw new ProviderError("rate limit too", 429);
      },
    };
    const pool = new KeyPoolProvider({
      id: "relay",
      cooldownMs: 1_000,
      now: () => now,
      accounts: [
        { label: "primary", provider: rateLimited },
        { label: "backup", provider: alsoLimited },
      ],
    });
    await assert.rejects(
      () => collect(pool.stream(request)),
      (error: unknown) => error instanceof ProviderError && error.status === 429,
    );
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 1);
    // All accounts are cooling down: the next call fails fast without issuing requests.
    await assert.rejects(() => collect(pool.stream(request)), /All 2 accounts for provider "relay"/);
    assert.equal(primaryCalls, 1);
    assert.equal(backupCalls, 1);
    now = 1_500;
    await assert.rejects(() => collect(pool.stream(request)), /about 1s/);
    now = 2_001;
    const events = await collect(pool.stream(request));
    assert.equal(primaryCalls, 2);
    assert.equal(events[0]?.type, "text");
    assert.equal(pool.activeAccountIndex, 0);
    assert.equal(isKeyRotationError(new ProviderError("unauthorized", 401)), true);
    assert.equal(isKeyRotationError(new ProviderError("server error", 500)), false);
    assert.equal(isKeyRotationError(new Error("rate limit text")), false);
  });
});
