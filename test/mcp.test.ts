import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, Session } from "../src/core/types.ts";
import type { FreeCodeConfig } from "../src/core/config.ts";
import { redactConfig } from "../src/core/config.ts";
import { createSession } from "../src/core/session.ts";
import { runAgent } from "../src/core/agent.ts";
import {
  connectMcpServers,
  formatToolResult,
  mcpToolName,
  normalizeParameters,
} from "../src/node/mcp.ts";
import { createNodeRuntime } from "../src/node/runtime.ts";
import { loadConfig } from "../src/node/config.ts";
import { startServer } from "../src/node/server.ts";
import {
  makeTempDir,
  readRequestBody,
  removeTempDir,
  ScriptedProvider,
  startTestHttpServer,
  sseChunk,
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
    "FAKE_TOKEN",
    "EXTRA_VAR",
    "TEST_SECRET",
    "REMOTE_TOKEN",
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

describe("MCP client over stdio", () => {
  it("connects, paginates tools, expands env, and wraps results", async () => {
    const dir = await makeTempDir();
    const realDir = await fs.realpath(dir);
    try {
      const setup = await connectMcpServers(
        {
          fake: {
            command: process.execPath,
            args: [fixturePath],
            env: {
              FAKE_MCP_PAGES: "1",
              FAKE_TOKEN: "${TEST_SECRET}",
              EXTRA_VAR: "${EXTRA_VAR}",
            },
          },
          // Disabled servers are never spawned, even if their command is bogus.
          disabled: { command: "definitely-not-a-real-mcp-binary", enabled: false },
        },
        { env: baseEnv({ TEST_SECRET: "s3cr3t", EXTRA_VAR: "expanded" }), cwd: dir },
      );
      try {
        assert.deepEqual(setup.warnings, []);
        assert.deepEqual(
          setup.tools.map((tool) => tool.definition.name),
          [
            "mcp_fake_echo",
            "mcp_fake_add",
            "mcp_fake_fail",
            "mcp_fake_error",
            "mcp_fake_slow",
            "mcp_fake_env",
          ],
        );
        for (const tool of setup.tools) {
          assert.equal(tool.permission, "mcp");
          assert.equal(tool.definition.parameters.type, "object");
          assert.match(tool.definition.description, /\(MCP server: fake\)/);
        }
        const byName = new Map(setup.tools.map((tool) => [tool.definition.name, tool]));
        const context = { cwd: dir, sessionId: "ses_test" };

        const echo = byName.get("mcp_fake_echo")!;
        assert.deepEqual(echo.definition.parameters.required, ["text"]);
        assert.deepEqual(echo.definition.parameters.properties.text?.type, "string");
        assert.equal(echo.summarize?.({ text: "hi" }), 'fake/echo {"text":"hi"}');
        assert.equal(echo.summarize?.({}), "fake/echo");
        assert.deepEqual(await echo.execute({ text: "hello" }, context), { output: "echo:hello" });
        assert.deepEqual(await byName.get("mcp_fake_add")!.execute({ a: 2, b: 3 }, context), {
          output: "5",
        });
        assert.deepEqual(await byName.get("mcp_fake_fail")!.execute({}, context), {
          output: "boom",
          isError: true,
        });
        await assert.rejects(
          () => byName.get("mcp_fake_error")!.execute({}, context),
          /tool exploded/,
        );
        const envResult = await byName.get("mcp_fake_env")!.execute({}, context);
        assert.deepEqual(JSON.parse(envResult.output), {
          token: "s3cr3t",
          extra: "expanded",
          cwd: realDir,
        });
      } finally {
        await setup.close();
      }
    } finally {
      await removeTempDir(dir);
    }
  });

  it("reports broken servers as warnings, keeps healthy ones, and closes cleanly", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "mcp.log");
    try {
      const setup = await connectMcpServers(
        {
          good: {
            command: process.execPath,
            args: [fixturePath],
            env: { FAKE_MCP_LOG_FILE: logPath },
          },
          crash: {
            command: process.execPath,
            args: [fixturePath],
            env: { FAKE_MCP_MODE: "crash" },
          },
          missing: { command: path.join(dir, "no-such-mcp-binary") },
        },
        { env: baseEnv(), cwd: dir },
      );
      try {
        assert.equal(setup.tools.length, 6);
        assert.equal(setup.warnings.length, 2);
        assert.ok(
          setup.warnings.some(
            (warning) => warning.includes('"crash"') && /intentional crash|exited/.test(warning),
          ),
          setup.warnings.join("\n"),
        );
        assert.ok(
          setup.warnings.some(
            (warning) => warning.includes('"missing"') && /failed to start/.test(warning),
          ),
          setup.warnings.join("\n"),
        );
      } finally {
        await setup.close();
        await setup.close();
      }
      const log = await fs.readFile(logPath, "utf8");
      assert.match(log, /"event":"close"/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("aborts an in-flight tool call but keeps the connection usable", async () => {
    const setup = await connectMcpServers(
      { fake: { command: process.execPath, args: [fixturePath] } },
      { env: baseEnv() },
    );
    try {
      const byName = new Map(setup.tools.map((tool) => [tool.definition.name, tool]));
      const controller = new AbortController();
      const pending = byName
        .get("mcp_fake_slow")!
        .execute({ ms: 5000 }, { cwd: ".", sessionId: "ses_test", signal: controller.signal });
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "AbortError");
        return true;
      });
      const echo = byName.get("mcp_fake_echo")!;
      assert.equal(
        (await echo.execute({ text: "still alive" }, { cwd: ".", sessionId: "ses_test" })).output,
        "echo:still alive",
      );
    } finally {
      await setup.close();
    }
  });

  it("times out servers that never finish initializing", async () => {
    const started = Date.now();
    const setup = await connectMcpServers(
      {
        hang: {
          command: process.execPath,
          args: [fixturePath],
          env: { FAKE_MCP_MODE: "hang" },
        },
      },
      { env: baseEnv(), connectTimeoutMs: 250 },
    );
    const elapsed = Date.now() - started;
    try {
      assert.equal(setup.tools.length, 0);
      assert.equal(setup.warnings.length, 1);
      assert.match(setup.warnings[0]!, /timed out after 250ms/);
      assert.ok(elapsed < 5000, `timed out too slowly: ${elapsed}ms`);
    } finally {
      await setup.close();
    }
  });
});

describe("MCP client over streamable HTTP", () => {
  it("initializes, streams SSE responses, sends session headers, and terminates", async () => {
    interface SeenRequest {
      method: string;
      headers: http.IncomingHttpHeaders;
      message?: Record<string, unknown>;
    }
    const seen: SeenRequest[] = [];
    let deleted = false;

    const provider = await startTestHttpServer(async (req, res) => {
      if (req.method === "DELETE") {
        deleted = true;
        seen.push({ method: "DELETE", headers: req.headers });
        res.writeHead(200);
        res.end();
        return;
      }
      const raw = await readRequestBody(req);
      const message = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      seen.push({
        method: typeof message.method === "string" ? message.method : "response",
        headers: req.headers,
        message,
      });
      if (req.headers.authorization !== "Bearer remote-secret") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const sessionHeaders = { "mcp-session-id": "sess-42" };
      if (message.method === "initialize") {
        res.writeHead(200, { ...sessionHeaders, "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "remote-fake", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202, sessionHeaders);
        res.end();
        return;
      }
      if (message.method === "tools/list") {
        res.writeHead(200, { ...sessionHeaders, "content-type": "text/event-stream" });
        res.write(": keep-alive\n\n");
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/message",
            params: { level: "info", data: "listing tools" },
          })}\n\n`,
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              tools: [
                {
                  name: "lookup",
                  description: "Look up a value",
                  inputSchema: {
                    type: "object",
                    properties: { key: { type: "string" } },
                    required: ["key"],
                  },
                },
              ],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      if (message.method === "tools/call") {
        const params = (message.params ?? {}) as { arguments?: Record<string, unknown> };
        const key = String(params.arguments?.key ?? "");
        if (key === "sse") {
          res.writeHead(200, { ...sessionHeaders, "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: "value-sse" }] },
            })}\n\n`,
          );
          res.end();
        } else {
          res.writeHead(200, { ...sessionHeaders, "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: `value:${key}` }] },
            }),
          );
        }
        return;
      }
      res.writeHead(200, { ...sessionHeaders, "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        }),
      );
    });

    try {
      const setup = await connectMcpServers(
        {
          remote: {
            url: `${provider.url}/mcp`,
            headers: { Authorization: "Bearer ${REMOTE_TOKEN}" },
          },
        },
        { env: baseEnv({ REMOTE_TOKEN: "remote-secret" }) },
      );
      try {
        assert.deepEqual(setup.warnings, []);
        assert.equal(setup.tools.length, 1);
        const lookup = setup.tools[0]!;
        assert.equal(lookup.definition.name, "mcp_remote_lookup");
        assert.equal(lookup.permission, "mcp");
        assert.equal(
          (await lookup.execute({ key: "abc" }, { cwd: "/", sessionId: "ses_test" })).output,
          "value:abc",
        );
        assert.equal(
          (await lookup.execute({ key: "sse" }, { cwd: "/", sessionId: "ses_test" })).output,
          "value-sse",
        );
      } finally {
        await setup.close();
      }
      assert.equal(deleted, true);
      const deleteRequest = seen.find((entry) => entry.method === "DELETE");
      assert.equal(deleteRequest?.headers["mcp-session-id"], "sess-42");

      const init = seen.find((entry) => entry.message?.method === "initialize");
      assert.equal(init?.headers.authorization, "Bearer remote-secret");
      assert.equal(init?.headers["mcp-session-id"], undefined);
      assert.equal(
        (init?.message?.params as { protocolVersion?: string } | undefined)?.protocolVersion,
        "2025-06-18",
      );
      const list = seen.find((entry) => entry.message?.method === "tools/list");
      assert.equal(list?.headers["mcp-session-id"], "sess-42");
      assert.equal(list?.headers["mcp-protocol-version"], "2025-06-18");
      const initialized = seen.find(
        (entry) => entry.message?.method === "notifications/initialized",
      );
      assert.equal(initialized?.headers["mcp-session-id"], "sess-42");

      const bad = await connectMcpServers(
        {
          bad: {
            type: "remote",
            url: `${provider.url}/mcp`,
            headers: { Authorization: "Bearer wrong" },
          },
        },
        { env: baseEnv() },
      );
      try {
        assert.equal(bad.tools.length, 0);
        assert.equal(bad.warnings.length, 1);
        assert.match(bad.warnings[0]!, /HTTP 401/);
      } finally {
        await bad.close();
      }
    } finally {
      await provider.close();
    }
  });
});

describe("MCP runtime and agent integration", () => {
  it("registers MCP tools on the node runtime and enforces permissions", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "runtime.log");
    try {
      const runtime = await createNodeRuntime({
        cwd: dir,
        config: {
          model: "mock/echo",
          mcp: {
            fake: {
              command: process.execPath,
              args: [fixturePath],
              env: { FAKE_MCP_LOG_FILE: logPath },
            },
            broken: {
              command: process.execPath,
              args: [fixturePath],
              env: { FAKE_MCP_MODE: "crash" },
            },
          },
        },
        env: baseEnv({
          FREECODE_CONFIG_DIR: path.join(dir, "config"),
          FREECODE_DATA_DIR: path.join(dir, "data"),
        }),
      });
      try {
        assert.ok(runtime.tools.names().includes("mcp_fake_echo"));
        assert.match(runtime.systemPrompt, /mcp_fake_echo/);
        assert.equal(runtime.mcpWarnings.length, 1);
        assert.match(runtime.mcpWarnings[0]!, /"broken"/);
        const echo = runtime.tools.get("mcp_fake_echo")!;
        assert.equal(
          (await echo.execute({ text: "via runtime" }, { cwd: dir, sessionId: "ses_test" })).output,
          "echo:via runtime",
        );

        const call = {
          id: "call_mcp_1",
          name: "mcp_fake_echo",
          arguments: JSON.stringify({ text: "from model" }),
        };
        // Without an approver, the mcp permission kind defaults to "ask" and the call is denied.
        const deniedSession = createSession({ cwd: dir });
        const deniedEvents: AgentEvent[] = [];
        const deniedProvider = new ScriptedProvider([
          { toolCalls: [call] },
          { text: "after denial" },
        ]);
        await runAgent(
          {
            provider: deniedProvider,
            model: "mock/echo",
            systemPrompt: "test",
            tools: runtime.tools,
            session: deniedSession,
            onEvent: (event) => {
              deniedEvents.push(event);
            },
          },
          "call mcp",
        );
        assert.ok(deniedEvents.some((event) => event.type === "permission-denied"));
        assert.equal(deniedProvider.requests[0]?.tools.some((tool) => tool.name === "mcp_fake_echo"), true);

        // Plan mode blocks MCP tools even when auto-approve is on.
        const planProvider = new ScriptedProvider([{ toolCalls: [call] }, { text: "after plan" }]);
        const planEvents: AgentEvent[] = [];
        await runAgent(
          {
            provider: planProvider,
            model: "mock/echo",
            systemPrompt: "test",
            tools: runtime.tools,
            session: createSession({ cwd: dir }),
            autoApprove: true,
            planMode: true,
            onEvent: (event) => {
              planEvents.push(event);
            },
          },
          "call mcp in plan mode",
        );
        const planDenied = planEvents.find((event) => event.type === "permission-denied");
        assert.equal(planDenied?.type, "permission-denied");
        if (planDenied?.type === "permission-denied") assert.match(planDenied.reason, /Plan mode/);

        // Auto-approval lets the tool call through and its result reaches the model.
        const okProvider = new ScriptedProvider([{ toolCalls: [call] }, { text: "all done" }]);
        const okEvents: AgentEvent[] = [];
        const okSession: Session = createSession({ cwd: dir });
        const result = await runAgent(
          {
            provider: okProvider,
            model: "mock/echo",
            systemPrompt: "test",
            tools: runtime.tools,
            session: okSession,
            autoApprove: true,
            onEvent: (event) => {
              okEvents.push(event);
            },
          },
          "call mcp with auto",
        );
        const toolResult = okEvents.find((event) => event.type === "tool-result");
        assert.equal(toolResult?.type, "tool-result");
        if (toolResult?.type === "tool-result") {
          assert.equal(toolResult.result.isError, undefined);
          assert.equal(toolResult.result.output, "echo:from model");
        }
        assert.equal(result.finalText, "all done");
        const toolMessage = okSession.messages.find((message) => message.role === "tool");
        assert.equal(toolMessage?.content, "echo:from model");
      } finally {
        await runtime.close();
        await runtime.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.match(await fs.readFile(logPath, "utf8"), /"event":"close"/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("exposes MCP tools via the server API and cleans up server processes", async () => {
    const dir = await makeTempDir();
    const logPath = path.join(dir, "api.log");
    const server = await startServer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      config: {
        model: "mock/echo",
        mcp: {
          fake: {
            command: process.execPath,
            args: [fixturePath],
            env: { FAKE_MCP_LOG_FILE: logPath },
          },
        },
      },
      env: baseEnv(),
    });
    try {
      const info = (await fetch(`${server.url}/api/info`).then((response) => response.json())) as {
        features: { mcp: number };
      };
      assert.equal(info.features.mcp, 1);
      const body = (await fetch(`${server.url}/api/tools`).then((response) => response.json())) as {
        tools: Array<{ name: string; description: string }>;
      };
      const mcpTool = body.tools.find((tool) => tool.name === "mcp_fake_echo");
      assert.ok(mcpTool);
      assert.match(mcpTool.description, /MCP server: fake/);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.match(await fs.readFile(logPath, "utf8"), /"event":"close"/);
    } finally {
      await server.close();
      await removeTempDir(dir);
    }
  });

  it("calls an MCP tool end-to-end from the CLI", async () => {
    const dir = await makeTempDir();
    const project = path.join(dir, "project");
    await fs.mkdir(project, { recursive: true });
    const logPath = path.join(dir, "cli-mcp.log");
    const seenTools: string[][] = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        messages?: Array<{ role?: string; content?: string }>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      seenTools.push((body.tools ?? []).map((tool) => tool.function?.name ?? ""));
      const messages = body.messages ?? [];
      const toolMessage = messages.find((message) => message.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!toolMessage) {
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_cli_mcp",
                      type: "function",
                      function: {
                        name: "mcp_fake_echo",
                        arguments: JSON.stringify({ text: "from mcp" }),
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
          sseChunk({
            choices: [{ delta: { content: `MCP said: ${toolMessage.content ?? ""}` } }],
          }),
        );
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
              env: { FAKE_MCP_LOG_FILE: logPath },
            },
            broken: {
              command: process.execPath,
              args: [fixturePath],
              env: { FAKE_MCP_MODE: "crash" },
            },
          },
        }),
        "utf8",
      );
      const result = await runCli(
        ["run", "--config", configPath, "--auto", "--json", "use the mcp tool"],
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
      assert.match(result.stderr, /Warning: MCP server "broken" unavailable/);
      const events = result.stdout
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AgentEvent);
      const toolCall = events.find((event) => event.type === "tool-call");
      assert.equal(toolCall?.type, "tool-call");
      if (toolCall?.type === "tool-call") assert.equal(toolCall.call.name, "mcp_fake_echo");
      const toolResult = events.find((event) => event.type === "tool-result");
      assert.equal(toolResult?.type, "tool-result");
      if (toolResult?.type === "tool-result") assert.equal(toolResult.result.output, "echo:from mcp");
      const done = events[events.length - 1];
      assert.equal(done?.type, "done");
      if (done?.type === "done") assert.equal(done.finalText, "MCP said: echo:from mcp");
      assert.equal(seenTools[0]?.includes("mcp_fake_echo"), true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.match(await fs.readFile(logPath, "utf8"), /"event":"close"/);
    } finally {
      await provider.close();
      await removeTempDir(dir);
    }
  });
});

describe("MCP config validation and helpers", () => {
  it("validates mcp server entries in config files", async () => {
    const dir = await makeTempDir();
    try {
      const cases: Array<[unknown, RegExp]> = [
        [{ mcp: [] }, /"mcp" must be an object/],
        [{ mcp: { s: "nope" } }, /mcp\.s must be an object/],
        [{ mcp: { s: { type: "grpc", url: "http://x" } } }, /type must be "local" or "remote"/],
        [{ mcp: { s: {} } }, /mcp\.s\.command must be a non-empty string/],
        [{ mcp: { s: { command: [] } } }, /mcp\.s\.command must be a non-empty string/],
        [{ mcp: { s: { command: "node", args: [1] } } }, /mcp\.s\.args must be an array of strings/],
        [{ mcp: { s: { command: "node", env: { A: 1 } } } }, /mcp\.s\.env must be an object of string values/],
        [{ mcp: { s: { type: "remote" } } }, /mcp\.s\.url must be a non-empty string/],
        [{ mcp: { s: { url: "http://x", headers: { A: 1 } } } }, /mcp\.s\.headers must be an object of string values/],
        [{ mcp: { s: { command: "node", url: "http://x" } } }, /either "command" or "url"/],
        [{ mcp: { s: { command: "node", enabled: "yes" } } }, /mcp\.s\.enabled must be a boolean/],
      ];
      for (const [index, [content, pattern]] of cases.entries()) {
        const file = path.join(dir, `bad-${index}.json`);
        await fs.writeFile(file, JSON.stringify(content), "utf8");
        await assert.rejects(() => loadConfig({ cwd: dir, configPath: file }), pattern);
      }
      const goodFile = path.join(dir, "good.json");
      await fs.writeFile(
        goodFile,
        JSON.stringify({
          mcp: {
            local: { command: ["node", "server.js"], args: ["--flag"], env: { TOKEN: "1" } },
            remote: {
              type: "remote",
              url: "http://127.0.0.1:3000/mcp",
              headers: { Authorization: "Bearer x" },
            },
            off: { command: "node", enabled: false },
          },
        }),
        "utf8",
      );
      const loaded = await loadConfig({ cwd: dir, configPath: goodFile });
      assert.deepEqual(Object.keys(loaded.config.mcp ?? {}), ["local", "remote", "off"]);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("redacts MCP headers and env values without mutating the source config", () => {
    const config: FreeCodeConfig = {
      mcp: {
        remote: {
          type: "remote",
          url: "http://127.0.0.1:3000/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        local: { command: "srv", env: { API_TOKEN: "secret", MODE: "test" } },
      },
    };
    const redacted = redactConfig(config);
    assert.deepEqual(redacted.mcp?.remote?.headers, { Authorization: "***" });
    assert.deepEqual(redacted.mcp?.local?.env, { API_TOKEN: "***", MODE: "***" });
    assert.equal(config.mcp?.remote?.headers?.Authorization, "Bearer secret");
    assert.equal(config.mcp?.local?.env?.API_TOKEN, "secret");
  });

  it("builds safe unique tool names and normalizes MCP input schemas", () => {
    const used = new Set<string>();
    assert.equal(mcpToolName("my server!", "do/thing", used), "mcp_my_server_do_thing");
    assert.equal(mcpToolName("a b", "c", used), "mcp_a_b_c");
    assert.equal(mcpToolName("a_b", "c", used), "mcp_a_b_c_2");
    const longName = mcpToolName("server".repeat(20), "tool".repeat(20), used);
    assert.ok(longName.length <= 64);
    const secondLong = mcpToolName("server".repeat(20), "tool".repeat(20), used);
    assert.ok(secondLong.length <= 64);
    assert.notEqual(secondLong, longName);
    assert.equal(mcpToolName("!!!", "???", used), "mcp_server_server");

    assert.deepEqual(normalizeParameters(null), { type: "object", properties: {} });
    const normalized = normalizeParameters({
      type: "object",
      properties: { x: { type: "string" } },
      required: ["x", 5],
      additionalProperties: false,
      $defs: { thing: { type: "string" } },
    });
    assert.deepEqual(normalized, {
      type: "object",
      properties: { x: { type: "string" } },
      required: ["x"],
      additionalProperties: false,
      $defs: { thing: { type: "string" } },
    });
  });

  it("formats MCP content blocks and errors", () => {
    assert.deepEqual(
      formatToolResult({
        content: [
          { type: "text", text: "line one" },
          { type: "image", mimeType: "image/png", data: "..." },
          { type: "resource", resource: { uri: "file:///a", text: "resource text" } },
          { type: "resource", resource: { uri: "file:///b" } },
          { type: "resource_link", uri: "https://example.com" },
        ],
      }),
      {
        output: [
          "line one",
          "[image: image/png]",
          "resource text",
          "[resource: file:///b]",
          "[resource link: https://example.com]",
        ].join("\n"),
      },
    );
    assert.deepEqual(formatToolResult({ isError: true, content: [{ type: "text", text: "bad" }] }), {
      output: "bad",
      isError: true,
    });
    assert.deepEqual(formatToolResult({ structuredContent: { ok: true } }), { output: '{"ok":true}' });
    assert.deepEqual(formatToolResult({ content: [] }), { output: "(no output)" });
    assert.deepEqual(formatToolResult(undefined), { output: "(no output)" });
  });
});
