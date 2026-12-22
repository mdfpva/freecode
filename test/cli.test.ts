import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, Session, SessionSummary } from "../src/core/types.ts";
import { VERSION } from "../src/version.ts";
import {
  makeTempDir,
  readRequestBody,
  removeTempDir,
  startTestHttpServer,
  sseChunk,
  waitFor,
} from "./helpers.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const SENSITIVE_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "OLLAMA_HOST",
  "OLLAMA_API_KEY",
  "FREECODE_MODEL",
  "FREECODE_AUTO",
  "FREECODE_CONFIG",
  "FREECODE_SERVER_TOKEN",
  "FREECODE_HOST",
  "FREECODE_PORT",
  "FREECODE_CORS",
  "FREECODE_OAUTH_AUTHORIZE_URL",
  "FREECODE_OAUTH_EXCHANGE_URL",
  "BROWSER",
];

function cleanEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SENSITIVE_ENV_KEYS) delete env[key];
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  Object.assign(env, overrides);
  return env;
}

function runCli(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number },
): Promise<CliResult> {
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
      reject(new Error(`CLI timed out after ${options.timeoutMs ?? 20_000}ms: freecode ${args.join(" ")}`));
    }, options.timeoutMs ?? 20_000);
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
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(options.stdin ?? "");
  });
}

function parseNdjson(stdout: string): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    events.push(JSON.parse(trimmed) as AgentEvent);
  }
  return events;
}

describe("freecode CLI", () => {
  let tempDir: string;
  let projectDir: string;
  let baseEnv: NodeJS.ProcessEnv;

  before(async () => {
    tempDir = await makeTempDir("freecode-cli-");
    projectDir = path.join(tempDir, "project");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, "notes.txt"), "line one\n", "utf8");
    baseEnv = cleanEnv({
      HOME: path.join(tempDir, "home"),
      FREECODE_CONFIG_DIR: path.join(tempDir, "config"),
      FREECODE_DATA_DIR: path.join(tempDir, "data"),
    });
  });

  after(async () => {
    await removeTempDir(tempDir);
  });

  it("prints version and help text", async () => {
    const version = await runCli(["--version"], { cwd: projectDir, env: baseEnv });
    assert.equal(version.code, 0);
    assert.equal(version.stdout, `freecode ${VERSION}\n`);
    assert.equal(version.stderr, "");

    const versionCmd = await runCli(["version"], { cwd: projectDir, env: baseEnv });
    assert.equal(versionCmd.code, 0);
    assert.equal(versionCmd.stdout, `freecode ${VERSION}\n`);

    const help = await runCli(["help"], { cwd: projectDir, env: baseEnv });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /freecode serve/);
    assert.match(help.stdout, /mock\/echo/);

    const badFlag = await runCli(["--definitely-not-a-flag"], { cwd: projectDir, env: baseEnv });
    assert.equal(badFlag.code, 1);
    assert.match(badFlag.stderr, /Unknown option: --definitely-not-a-flag/);
    assert.match(badFlag.stderr, /freecode --help/);
  });

  it("lists models with readiness and marks the default", async () => {
    const json = await runCli(["models", "--json"], { cwd: projectDir, env: baseEnv });
    assert.equal(json.code, 0, json.stderr);
    const data = JSON.parse(json.stdout) as {
      models: Array<{ ref: string; available: boolean; isDefault: boolean; apiKeyEnv?: string }>;
    };
    const mock = data.models.find((model) => model.ref === "mock/echo");
    assert.deepEqual(
      { available: mock?.available, isDefault: mock?.isDefault },
      { available: true, isDefault: false },
    );
    const openai = data.models.find((model) => model.ref === "openai/gpt-4.1");
    assert.equal(openai?.available, false);
    assert.equal(openai?.apiKeyEnv, "OPENAI_API_KEY");

    const withKey = await runCli(["models", "--json"], {
      cwd: projectDir,
      env: { ...baseEnv, OPENAI_API_KEY: "sk-test" },
    });
    const withKeyData = JSON.parse(withKey.stdout) as {
      models: Array<{ ref: string; available: boolean; isDefault: boolean }>;
    };
    assert.equal(withKeyData.models.find((model) => model.ref === "openai/gpt-4.1")?.available, true);
    assert.equal(withKeyData.models.find((model) => model.ref === "openai/gpt-4.1")?.isDefault, true);

    const human = await runCli(["models"], { cwd: projectDir, env: baseEnv });
    assert.equal(human.code, 0);
    assert.match(human.stdout, /mock\/echo/);
    assert.match(human.stdout, /needs OPENAI_API_KEY/);
  });

  it("prints effective config with secrets redacted", async () => {
    const configPath = path.join(tempDir, "explicit-config.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        model: "mock/echo",
        provider: {
          openai: { apiKey: "sk-secret" },
          custom: { type: "openai", baseURL: "http://127.0.0.1:9/v1", apiKey: "custom-secret" },
        },
        server: { token: "server-secret" },
      }),
      "utf8",
    );
    const result = await runCli(["config", "--config", configPath, "--json"], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as {
      model?: string;
      provider?: Record<string, { apiKey?: string; baseURL?: string }>;
      server?: { token?: string };
    };
    assert.equal(parsed.model, "mock/echo");
    assert.equal(parsed.provider?.openai?.apiKey, "***");
    assert.equal(parsed.provider?.custom?.apiKey, "***");
    assert.equal(parsed.provider?.custom?.baseURL, "http://127.0.0.1:9/v1");
    assert.equal(parsed.server?.token, "***");
    assert.doesNotMatch(result.stdout, /sk-secret|custom-secret|server-secret/);

    const paths = await runCli(["config", "path"], { cwd: projectDir, env: baseEnv });
    assert.equal(paths.code, 0);
    assert.match(paths.stdout, /config dir:/);
    assert.match(paths.stdout, /data dir:/);

    const human = await runCli(["config"], { cwd: projectDir, env: baseEnv });
    assert.equal(human.code, 0);
    assert.match(human.stdout, /Config files:/);
    assert.match(human.stdout, /none; using defaults/);
  });

  it("runs a one-shot prompt as NDJSON, persists sessions, and continues them", async () => {
    const sessionId = "ses_cli_oneshot";
    const first = await runCli(
      ["run", "--model", "mock/echo", "--session", sessionId, "--json", "hello", "cli"],
      { cwd: projectDir, env: baseEnv },
    );
    assert.equal(first.code, 0, first.stderr);
    const events = parseNdjson(first.stdout);
    assert.deepEqual(
      events.map((event) => event.type),
      ["user-message", "step-start", "text-delta", "assistant-message", "step-finish", "done"],
    );
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.finalText, "Mock response: hello cli");
      assert.equal(done.stoppedReason, "completed");
      assert.equal(done.session.id, sessionId);
      assert.equal(done.session.title, "hello cli");
      assert.equal(done.session.messages.length, 2);
    }

    const listing = await runCli(["sessions", "list", "--json"], { cwd: projectDir, env: baseEnv });
    assert.equal(listing.code, 0, listing.stderr);
    const summaries = (JSON.parse(listing.stdout) as { sessions: SessionSummary[] }).sessions;
    const summary = summaries.find((item) => item.id === sessionId);
    assert.equal(summary?.title, "hello cli");
    assert.equal(summary?.messageCount, 2);
    assert.equal(summary?.model, "mock/echo");

    // Continuing without --model must reuse the model stored on the session.
    const second = await runCli(["run", "--session", sessionId, "--json", "follow up"], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(second.code, 0, second.stderr);
    const secondEvents = parseNdjson(second.stdout);
    const secondDone = secondEvents[secondEvents.length - 1];
    assert.equal(secondDone?.type, "done");
    if (secondDone?.type === "done") {
      assert.equal(secondDone.finalText, "Mock response: follow up");
      assert.equal(secondDone.session.messages.length, 4);
    }

    const shown = await runCli(["sessions", "show", sessionId, "--json"], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(shown.code, 0, shown.stderr);
    const session = JSON.parse(shown.stdout) as Session;
    assert.equal(session.id, sessionId);
    assert.deepEqual(
      session.messages.map((message) => message.role),
      ["user", "assistant", "user", "assistant"],
    );

    const humanShow = await runCli(["sessions", "show", sessionId], { cwd: projectDir, env: baseEnv });
    assert.equal(humanShow.code, 0);
    assert.match(humanShow.stdout, /\[user\]/);
    assert.match(humanShow.stdout, /Mock response: follow up/);

    const deleted = await runCli(["sessions", "delete", sessionId], { cwd: projectDir, env: baseEnv });
    assert.equal(deleted.code, 0);
    assert.match(deleted.stdout, /Deleted session ses_cli_oneshot/);
    const missing = await runCli(["sessions", "show", sessionId], { cwd: projectDir, env: baseEnv });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Session not found/);
    const deleteAgain = await runCli(["sessions", "delete", sessionId], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(deleteAgain.code, 1);
  });

  it("reads a prompt from stdin and prints plain text without --json", async () => {
    const piped = await runCli(["run", "--model", "mock/echo", "--json"], {
      cwd: projectDir,
      env: baseEnv,
      stdin: "from stdin\n",
    });
    assert.equal(piped.code, 0, piped.stderr);
    const events = parseNdjson(piped.stdout);
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") assert.equal(done.finalText, "Mock response: from stdin");

    const plain = await runCli(["run", "--model", "mock/echo", "plain prompt"], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(plain.stdout, "Mock response: plain prompt\n");
  });

  it("fails with a clear message when no model is configured", async () => {
    const result = await runCli(["run", "hello"], { cwd: projectDir, env: baseEnv });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No model configured/);
    assert.match(result.stderr, /mock\/echo/);
  });

  it("init writes guided/batch configs with secure permissions and validates providers", async () => {
    const initDir = path.join(tempDir, "init-configs");
    await fs.mkdir(initDir, { recursive: true });

    const mockConfig = path.join(initDir, "mock.json");
    const mock = await runCli(["init", "--provider", "mock", "--config", mockConfig], {
      cwd: projectDir,
      env: baseEnv,
    });
    assert.equal(mock.code, 0, mock.stderr);
    assert.match(mock.stdout, /Saved configuration/);
    assert.match(mock.stdout, /freecode serve/);
    assert.deepEqual(JSON.parse(await fs.readFile(mockConfig, "utf8")), {
      model: "mock/echo",
    });
    assert.equal((await fs.stat(mockConfig)).mode & 0o777, 0o600);

    const customConfig = path.join(initDir, "custom.json");
    const custom = await runCli(
      [
        "init",
        "--provider",
        "custom-openai",
        "--base-url",
        "http://127.0.0.1:9999/v1",
        "--api-key",
        "sk-custom-secret",
        "--model",
        "my-model",
        "--small-model",
        "mini",
        "--auto",
        "--config",
        customConfig,
      ],
      { cwd: projectDir, env: baseEnv },
    );
    assert.equal(custom.code, 0, custom.stderr);
    assert.doesNotMatch(custom.stdout, /sk-custom-secret/);
    assert.match(custom.stdout, /API key stored/);
    assert.match(custom.stdout, /smallModel: custom\/mini/);
    assert.deepEqual(JSON.parse(await fs.readFile(customConfig, "utf8")), {
      model: "custom/my-model",
      smallModel: "custom/mini",
      autoApprove: true,
      provider: {
        custom: {
          type: "openai",
          baseURL: "http://127.0.0.1:9999/v1",
          apiKey: "sk-custom-secret",
        },
      },
    });
    assert.equal((await fs.stat(customConfig)).mode & 0o777, 0o600);

    const openrouterConfig = path.join(initDir, "openrouter.json");
    const openrouter = await runCli(
      [
        "init",
        "--provider",
        "openrouter",
        "--api-key",
        "sk-or-test",
        "--model",
        "anthropic/claude-sonnet-4.5",
        "--config",
        openrouterConfig,
      ],
      { cwd: projectDir, env: baseEnv },
    );
    assert.equal(openrouter.code, 0, openrouter.stderr);
    const openrouterData = JSON.parse(await fs.readFile(openrouterConfig, "utf8")) as {
      model: string;
      provider?: { openrouter?: { apiKey?: string } };
    };
    assert.equal(openrouterData.model, "openrouter/anthropic/claude-sonnet-4.5");
    assert.equal(openrouterData.provider?.openrouter?.apiKey, "sk-or-test");

    const interactive = await runCli(["init"], {
      cwd: projectDir,
      env: { ...baseEnv, FREECODE_CONFIG_DIR: path.join(initDir, "interactive-config") },
      stdin: "\n11\n",
    });
    assert.equal(interactive.code, 0, interactive.stderr);
    assert.match(interactive.stdout, /FreeCode setup/);
    assert.match(interactive.stdout, /Save config to global/);
    assert.match(interactive.stdout, /OpenRouter \(recommended/);
    assert.deepEqual(
      JSON.parse(
        await fs.readFile(path.join(initDir, "interactive-config", "config.json"), "utf8"),
      ),
      { model: "mock/echo" },
    );

    const unknown = await runCli(
      ["init", "--provider", "not-a-provider", "--model", "x/y", "--config", path.join(initDir, "bad.json")],
      { cwd: projectDir, env: baseEnv },
    );
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /Unknown setup provider "not-a-provider"/);
    assert.match(unknown.stderr, /openrouter/);
  });

  it("models --refresh fetches live catalogs with free filtering and warnings", async () => {
    let okAuth = "";
    const providerServer = await startTestHttpServer((req, res) => {
      const url = req.url ?? "";
      if (url === "/ok/models") {
        okAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "paid",
                name: "Paid One",
                context_length: 128000,
                pricing: { prompt: "0.000001", completion: "0.000002" },
              },
              {
                id: "free-one:free",
                name: "Free One",
                context_length: 64000,
                pricing: { prompt: "0", completion: "0" },
              },
            ],
          }),
        );
        return;
      }
      if (url === "/bad/models") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream down");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    try {
      const configPath = path.join(tempDir, "refresh-config.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          model: "ok/free-one:free",
          provider: {
            ok: { type: "openai", baseURL: `${providerServer.url}/ok`, apiKey: "ok-key" },
            bad: { type: "openai", baseURL: `${providerServer.url}/bad`, apiKey: "bad-key" },
          },
        }),
        "utf8",
      );

      const json = await runCli(["models", "--refresh", "--config", configPath, "--json"], {
        cwd: projectDir,
        env: baseEnv,
      });
      assert.equal(json.code, 0, json.stderr);
      assert.equal(okAuth, "Bearer ok-key");
      const parsed = JSON.parse(json.stdout) as {
        models: Array<{
          ref: string;
          source: string;
          free?: boolean;
          isDefault: boolean;
          promptPricePerMillion?: number;
          completionPricePerMillion?: number;
          contextLength?: number;
        }>;
        warnings: string[];
        provider: string | null;
        freeOnly: boolean;
      };
      assert.equal(parsed.provider, null);
      assert.equal(parsed.freeOnly, false);
      assert.equal(parsed.warnings.length, 1);
      assert.match(parsed.warnings[0]!, /^bad: bad API error \(500\): .*upstream down/);
      const paid = parsed.models.find((model) => model.ref === "ok/paid");
      assert.deepEqual(
        {
          source: paid?.source,
          free: paid?.free,
          isDefault: paid?.isDefault,
          promptPricePerMillion: paid?.promptPricePerMillion,
          completionPricePerMillion: paid?.completionPricePerMillion,
          contextLength: paid?.contextLength,
        },
        {
          source: "discovered",
          free: undefined,
          isDefault: false,
          promptPricePerMillion: 1,
          completionPricePerMillion: 2,
          contextLength: 128000,
        },
      );
      const freeModel = parsed.models.find((model) => model.ref === "ok/free-one:free");
      assert.equal(freeModel?.free, true);
      assert.equal(freeModel?.isDefault, true);

      const freeJson = await runCli(
        ["models", "--refresh", "--config", configPath, "--provider", "ok", "--free", "--json"],
        { cwd: projectDir, env: baseEnv },
      );
      assert.equal(freeJson.code, 0, freeJson.stderr);
      const freeParsed = JSON.parse(freeJson.stdout) as {
        models: Array<{ ref: string }>;
        warnings: string[];
        provider: string | null;
        freeOnly: boolean;
      };
      assert.equal(freeParsed.provider, "ok");
      assert.equal(freeParsed.freeOnly, true);
      assert.deepEqual(freeParsed.warnings, []);
      assert.deepEqual(
        freeParsed.models.map((model) => model.ref),
        ["ok/free-one:free"],
      );

      const human = await runCli(
        ["models", "--refresh", "--config", configPath, "--provider", "ok"],
        { cwd: projectDir, env: baseEnv },
      );
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /ok\/paid/);
      assert.match(human.stdout, /\$1 \/ \$2 per 1M tokens · 128K context/);
      assert.match(human.stdout, /ok\/free-one:free/);
      assert.match(human.stdout, /free · 64K context/);
      assert.equal(human.stderr, "");

      const missing = await runCli(
        ["models", "--refresh", "--config", configPath, "--provider", "missing"],
        { cwd: projectDir, env: baseEnv },
      );
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /Unknown provider "missing"/);
    } finally {
      await providerServer.close();
    }
  });

  it("runs tools end-to-end with a custom provider and --auto", async () => {
    // A fake OpenAI-compatible endpoint that asks for a file write, then confirms.
    const seenRequests: Array<Record<string, unknown>> = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      seenRequests.push(body);
      const messages = (body.messages ?? []) as Array<{ role?: string }>;
      const hasToolResult = messages.some((message) => message.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!hasToolResult) {
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_cli_write",
                      type: "function",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "generated/hello.txt",
                          content: "written by the CLI fake model\n",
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
        res.write(sseChunk({ choices: [{ delta: { content: "Created generated/hello.txt." } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const configPath = path.join(tempDir, "fake-provider.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          model: "fake/test-model",
          provider: {
            fake: {
              type: "openai",
              baseURL: provider.url,
              apiKey: "fake-key",
              models: ["test-model"],
            },
          },
        }),
        "utf8",
      );

      const result = await runCli(["run", "--config", configPath, "--auto", "--json", "create the file"], {
        cwd: projectDir,
        env: baseEnv,
      });
      assert.equal(result.code, 0, result.stderr);
      const events = parseNdjson(result.stdout);
      const toolCall = events.find((event) => event.type === "tool-call");
      assert.equal(toolCall?.type, "tool-call");
      if (toolCall?.type === "tool-call") {
        assert.equal(toolCall.call.name, "write");
        assert.equal(toolCall.summary, "generated/hello.txt");
      }
      const toolResult = events.find((event) => event.type === "tool-result");
      assert.equal(toolResult?.type, "tool-result");
      if (toolResult?.type === "tool-result") {
        assert.equal(toolResult.result.isError, undefined);
        assert.match(toolResult.result.output, /Wrote 30 bytes to generated\/hello\.txt/);
      }
      const done = events[events.length - 1];
      assert.equal(done?.type, "done");
      if (done?.type === "done") {
        assert.equal(done.finalText, "Created generated/hello.txt.");
        assert.equal(done.stoppedReason, "completed");
      }
      const written = await fs.readFile(path.join(projectDir, "generated", "hello.txt"), "utf8");
      assert.equal(written, "written by the CLI fake model\n");
      assert.equal(seenRequests.length, 2);
      assert.equal((seenRequests[0]?.model as string), "test-model");
      // The system prompt should include project instructions context and the available bash tool.
      const firstMessages = seenRequests[0]?.messages as Array<{ role: string; content?: string }>;
      assert.equal(firstMessages[0]?.role, "system");
      assert.match(firstMessages[0]?.content ?? "", /FreeCode/);
      assert.match(firstMessages[0]?.content ?? "", /bash/);

      // Plan mode blocks edits even when --auto is supplied.
      await fs.rm(path.join(projectDir, "generated"), { recursive: true, force: true });
      const planned = await runCli(
        ["run", "--config", configPath, "--auto", "--plan", "--json", "try to write"],
        { cwd: projectDir, env: baseEnv },
      );
      assert.equal(planned.code, 0, planned.stderr);
      const plannedEvents = parseNdjson(planned.stdout);
      const denied = plannedEvents.find((event) => event.type === "permission-denied");
      assert.equal(denied?.type, "permission-denied");
      if (denied?.type === "permission-denied") assert.match(denied.reason, /Plan mode/);
      const exists = await fs
        .stat(path.join(projectDir, "generated", "hello.txt"))
        .then(() => true)
        .catch(() => false);
      assert.equal(exists, false);
    } finally {
      await provider.close();
    }
  });

  it("init offers to open the selected provider API-key page before key entry", { skip: process.platform === "win32" }, async () => {
    const openedUrlPath = path.join(tempDir, "opened-api-key-page.txt");
    const browserScript = path.join(tempDir, "fake-browser.cjs");
    await fs.writeFile(
      browserScript,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.FREECODE_BROWSER_URL_FILE, process.argv[2] || "");\n`,
      "utf8",
    );
    await fs.chmod(browserScript, 0o700);
    const models = await startTestHttpServer((req, res) => {
      assert.equal(req.url, "/v1/models");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-chat" }] }));
    });
    try {
      const configPath = path.join(tempDir, "deepseek-init.json");
      const result = await runCli(
        ["init", "--provider", "deepseek", "--base-url", `${models.url}/v1`, "--config", configPath],
        {
          cwd: projectDir,
          env: {
            ...baseEnv,
            BROWSER: browserScript,
            FREECODE_BROWSER_URL_FILE: openedUrlPath,
          },
          stdin: "\nsk-test-key\n\n\nn\n",
        },
      );
      assert.equal(result.code, 0, `${result.stderr}\\nSTDOUT:\\n${result.stdout}`);
      assert.match(result.stdout, /Open the DeepSeek API key page in your browser now\? \[Y\/n\]/);
      assert.match(result.stdout, /After signing in, create or copy an API key and paste it below/);
      assert.match(result.stdout, /Saved configuration/);
      await waitFor(() => fs.access(openedUrlPath).then(() => true).catch(() => false));
      assert.equal(await fs.readFile(openedUrlPath, "utf8"), "https://platform.deepseek.com/api_keys");
      const saved = JSON.parse(await fs.readFile(configPath, "utf8")) as {
        model?: string;
        provider?: { deepseek?: { apiKey?: string; baseURL?: string } };
      };
      assert.equal(saved.model, "deepseek/deepseek-chat");
      assert.equal(saved.provider?.deepseek?.apiKey, "sk-test-key");
      assert.equal(saved.provider?.deepseek?.baseURL, `${models.url}/v1`);
    } finally {
      await models.close();
    }
  });

  it("auth add/list/remove manage multiple provider keys in config", async () => {
    const authConfigDir = path.join(tempDir, "auth-cli-config");
    const authEnv = {
      ...baseEnv,
      FREECODE_CONFIG_DIR: authConfigDir,
      FREECODE_DATA_DIR: path.join(tempDir, "auth-cli-data"),
      TEAM_KEY: "sk-or-team-secret",
    };
    const authConfigPath = path.join(authConfigDir, "config.json");

    const addPrimary = await runCli(
      ["auth", "add", "openrouter", "--api-key", "sk-or-primary-secret", "--json"],
      { cwd: projectDir, env: authEnv },
    );
    assert.equal(addPrimary.code, 0, addPrimary.stderr);
    const primaryJson = JSON.parse(addPrimary.stdout) as {
      savedAs: string;
      accountCount: number;
      maskedKey: string;
      configPath: string;
    };
    assert.equal(primaryJson.savedAs, "primary");
    assert.equal(primaryJson.accountCount, 1);
    assert.equal(primaryJson.configPath, authConfigPath);
    assert.equal(primaryJson.maskedKey, "sk-o\u2026cret");
    assert.doesNotMatch(addPrimary.stdout, /sk-or-primary-secret/);

    const addWork = await runCli(
      [
        "auth",
        "add",
        "openrouter",
        "--api-key",
        "sk-or-work-secret",
        "--label",
        "work",
        "--json",
      ],
      { cwd: projectDir, env: authEnv },
    );
    assert.equal(addWork.code, 0, addWork.stderr);
    const workJson = JSON.parse(addWork.stdout) as {
      savedAs: string;
      accountCount: number;
      label: string;
    };
    assert.equal(workJson.savedAs, "account");
    assert.equal(workJson.accountCount, 2);
    assert.equal(workJson.label, "work");
    assert.doesNotMatch(addWork.stdout, /sk-or-work-secret/);

    const addEnv = await runCli(
      [
        "auth",
        "add",
        "openrouter",
        "--api-key-env",
        "TEAM_KEY",
        "--label",
        "team",
        "--json",
      ],
      { cwd: projectDir, env: authEnv },
    );
    assert.equal(addEnv.code, 0, addEnv.stderr);
    const envJson = JSON.parse(addEnv.stdout) as { apiKeyEnv: string; accountCount: number };
    assert.equal(envJson.apiKeyEnv, "TEAM_KEY");
    assert.equal(envJson.accountCount, 3);

    const listJson = await runCli(["auth", "list", "openrouter", "--json"], {
      cwd: projectDir,
      env: authEnv,
    });
    assert.equal(listJson.code, 0, listJson.stderr);
    const listed = JSON.parse(listJson.stdout) as {
      providers: Array<{ id: string; accounts: Array<{ label?: string; source: string; maskedKey: string }> }>;
    };
    assert.equal(listed.providers[0]?.id, "openrouter");
    assert.deepEqual(
      listed.providers[0]?.accounts.map((account) => [account.label, account.source]),
      [
        [undefined, "apiKey"],
        ["work", "account"],
        ["team", "account"],
      ],
    );
    assert.doesNotMatch(listJson.stdout, /sk-or-primary-secret|sk-or-work-secret/);

    const listHuman = await runCli(["auth", "list", "openrouter"], {
      cwd: projectDir,
      env: authEnv,
    });
    assert.equal(listHuman.code, 0, listHuman.stderr);
    assert.match(listHuman.stdout, /openrouter \(openai\)/);
    assert.match(listHuman.stdout, /work/);
    assert.match(listHuman.stdout, /env:TEAM_KEY/);
    assert.doesNotMatch(listHuman.stdout, /sk-or-work-secret/);

    const duplicate = await runCli(["auth", "add", "openrouter", "--api-key", "sk-or-work-secret"], {
      cwd: projectDir,
      env: authEnv,
    });
    assert.equal(duplicate.code, 1);
    assert.match(duplicate.stderr, /already configured/);

    const removeLabel = await runCli(["auth", "remove", "openrouter", "team", "--json"], {
      cwd: projectDir,
      env: authEnv,
    });
    assert.equal(removeLabel.code, 0, removeLabel.stderr);
    const removed = JSON.parse(removeLabel.stdout) as {
      removed: { slot: string; label?: string; apiKeyEnv?: string };
      remaining: number;
    };
    assert.equal(removed.removed.label, "team");
    assert.equal(removed.removed.apiKeyEnv, "TEAM_KEY");
    assert.equal(removed.remaining, 2);
    const stored = JSON.parse(await fs.readFile(authConfigPath, "utf8")) as {
      provider?: { openrouter?: { apiKey?: string; accounts?: Array<{ label?: string }> } };
    };
    assert.equal(stored.provider?.openrouter?.apiKey, "sk-or-primary-secret");
    assert.deepEqual(
      stored.provider?.openrouter?.accounts?.map((account) => account.label),
      ["work"],
    );

    const custom = await runCli(
      [
        "auth",
        "add",
        "myrelay",
        "--type",
        "openai",
        "--base-url",
        "http://127.0.0.1:1234/v1",
        "--api-key",
        "relay-key",
        "--label",
        "local",
      ],
      { cwd: projectDir, env: authEnv },
    );
    assert.equal(custom.code, 0, custom.stderr);
    assert.match(custom.stdout, /Added key rela\u2026-key \(local\)/);

    const customMissingBase = await runCli(
      ["auth", "add", "otherrelay", "--type", "openai", "--api-key", "k"],
      { cwd: projectDir, env: authEnv },
    );
    assert.equal(customMissingBase.code, 1);
    assert.match(customMissingBase.stderr, /requires --base-url/);

    const missingKey = await runCli(["auth", "add", "openrouter"], {
      cwd: projectDir,
      env: authEnv,
    });
    assert.equal(missingKey.code, 1);
    assert.match(missingKey.stderr, /Pass --api-key/);

    const badSub = await runCli(["auth", "bogus"], { cwd: projectDir, env: authEnv });
    assert.equal(badSub.code, 1);
    assert.match(badSub.stderr, /Unknown auth subcommand: bogus/);
  });

  it("auth login and init --login complete manual OAuth flows", async () => {
    const exchangeBodies: Array<Record<string, unknown>> = [];
    const exchange = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      exchangeBodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ key: `sk-or-cli-${String(body.code)}` }));
    });
    try {
      const loginConfigDir = path.join(tempDir, "auth-login-config");
      const loginEnv = {
        ...baseEnv,
        FREECODE_CONFIG_DIR: loginConfigDir,
        FREECODE_DATA_DIR: path.join(tempDir, "auth-login-data"),
        FREECODE_OAUTH_AUTHORIZE_URL: "http://auth.test/auth",
        FREECODE_OAUTH_EXCHANGE_URL: exchange.url,
      };
      const login = await runCli(
        ["auth", "login", "openrouter", "--manual", "--label", "personal"],
        {
          cwd: projectDir,
          env: loginEnv,
          stdin: "http://localhost/?code=login-code\n",
        },
      );
      assert.equal(login.code, 0, login.stderr);
      assert.match(login.stdout, /http:\/\/auth\.test\/auth\?code_challenge=/);
      assert.match(login.stdout, /Signed in to OpenRouter/);
      assert.doesNotMatch(login.stdout, /sk-or-cli-login-code/);
      assert.equal(exchangeBodies[0]?.code, "login-code");
      assert.equal(exchangeBodies[0]?.code_challenge_method, "S256");
      const loginConfig = JSON.parse(
        await fs.readFile(path.join(loginConfigDir, "config.json"), "utf8"),
      ) as { provider?: { openrouter?: { accounts?: Array<{ label?: string; apiKey?: string }> } } };
      assert.deepEqual(loginConfig.provider?.openrouter?.accounts, [
        { label: "personal", apiKey: "sk-or-cli-login-code" },
      ]);

      const unsupported = await runCli(["auth", "login", "anthropic"], {
        cwd: projectDir,
        env: loginEnv,
      });
      assert.equal(unsupported.code, 1);
      assert.match(unsupported.stderr, /only available for OpenRouter/);

      const initConfig = path.join(tempDir, "init-login.json");
      const init = await runCli(
        [
          "init",
          "--provider",
          "openrouter",
          "--login",
          "--manual",
          "--model",
          "anthropic/claude-sonnet-4.5",
          "--config",
          initConfig,
        ],
        {
          cwd: projectDir,
          env: {
            ...loginEnv,
            FREECODE_CONFIG_DIR: path.join(tempDir, "init-login-config-dir"),
          },
          stdin: "init-code\n",
        },
      );
      assert.equal(init.code, 0, init.stderr);
      assert.match(init.stdout, /Starting OpenRouter sign-in/);
      assert.match(init.stdout, /Signed in to OpenRouter/);
      assert.doesNotMatch(init.stdout, /sk-or-cli-init-code/);
      assert.equal(exchangeBodies[1]?.code, "init-code");
      const initData = JSON.parse(await fs.readFile(initConfig, "utf8")) as {
        model?: string;
        provider?: { openrouter?: { apiKey?: string } };
      };
      assert.equal(initData.model, "openrouter/anthropic/claude-sonnet-4.5");
      assert.equal(initData.provider?.openrouter?.apiKey, "sk-or-cli-init-code");
      assert.equal((await fs.stat(initConfig)).mode & 0o777, 0o600);
    } finally {
      await exchange.close();
    }
  });
});
