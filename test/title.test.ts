import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, Provider, Session } from "../src/core/types.ts";
import { cleanSessionTitle, generateSessionTitle } from "../src/core/title.ts";
import { runAgent } from "../src/core/agent.ts";
import { createSession, deriveTitle } from "../src/core/session.ts";
import { parseSSE } from "../src/core/sse.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { createNodeRuntime } from "../src/node/runtime.ts";
import { loadConfig } from "../src/node/config.ts";
import { startServer } from "../src/node/server.ts";
import { BROWSER_WORKSPACE_CWD, runLocalAgent } from "../src/web/local-agent.ts";
import {
  DEFAULT_SETTINGS,
  buildLocalConfig,
  localModelRef,
  type WebSettings,
} from "../src/web/settings.ts";
import {
  ScriptedProvider,
  makeTempDir,
  readRequestBody,
  removeTempDir,
  sseChunk,
  startTestHttpServer,
} from "./helpers.ts";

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

function parseJsonLines(stdout: string): AgentEvent[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as AgentEvent);
}

describe("session title generation", () => {
  it("cleans model output into a single-line title", () => {
    assert.equal(cleanSessionTitle("\n## Fix parser bug\nmore details"), "Fix parser bug");
    assert.equal(cleanSessionTitle('  "Add login flow."  '), "Add login flow");
    assert.equal(cleanSessionTitle("Title: Refactor MCP client\n"), "Refactor MCP client");
    assert.equal(cleanSessionTitle("- **Update README**"), "Update README");
    assert.equal(cleanSessionTitle("   \n\t "), null);
    const long = cleanSessionTitle("a".repeat(80));
    assert.equal(long?.length, 60);
    assert.ok(long?.endsWith("..."));
  });

  it("asks the configured model and returns null on errors, aborts, and timeouts", async () => {
    const provider = new ScriptedProvider([{ text: '  "Simplify auth flow."  ' }]);
    const title = await generateSessionTitle({
      provider,
      model: "tiny",
      prompt: "Please simplify the auth flow in src/auth.ts",
      assistantText: "Done; extracted a helper.",
    });
    assert.equal(title, "Simplify auth flow");
    const request = provider.requests[0]!;
    assert.equal(request.model, "tiny");
    assert.deepEqual(request.tools, []);
    assert.match(request.system, /session titles/i);
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0]?.role, "user");
    assert.match(request.messages[0]?.content ?? "", /Please simplify the auth flow/);
    assert.match(request.messages[0]?.content ?? "", /extracted a helper/);
    assert.equal(request.maxTokens, 64);

    const failing = new ScriptedProvider([{ error: new Error("upstream down") }]);
    assert.equal(
      await generateSessionTitle({ provider: failing, model: "tiny", prompt: "hi" }),
      null,
    );

    const abortedProvider = new ScriptedProvider([{ text: "unused" }]);
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await generateSessionTitle({
        provider: abortedProvider,
        model: "tiny",
        prompt: "hi",
        signal: controller.signal,
      }),
      null,
    );
    assert.equal(abortedProvider.requests.length, 0);

    const hangingProvider: Provider = {
      id: "hang",
      async *stream(request) {
        await new Promise<void>((_resolve, reject) => {
          if (request.signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
        yield { type: "done" };
      },
    };
    const started = Date.now();
    assert.equal(
      await generateSessionTitle({
        provider: hangingProvider,
        model: "tiny",
        prompt: "hi",
        timeoutMs: 40,
      }),
      null,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it("runAgent generates a title once for a new session and keeps explicit titles", async () => {
    const workspace = new MemoryWorkspaceFs();
    const tools = createCoreToolRegistry(workspace, { webFetch: false });
    const mainProvider = new ScriptedProvider([
      { text: "I fixed the parser." },
      { text: "Follow-up done." },
    ]);
    const titleProvider = new ScriptedProvider([{ text: "**Fix parser bug**" }]);
    const session = createSession({ cwd: "/" });
    const events: AgentEvent[] = [];
    const saves: Session[] = [];
    const result = await runAgent(
      {
        provider: mainProvider,
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session,
        titleModel: { provider: titleProvider, model: "tiny" },
        onEvent: (event) => {
          events.push(event);
        },
        saveSession: async (updated) => {
          saves.push(structuredClone(updated));
        },
      },
      "please fix the parser bug",
    );
    assert.equal(result.finalText, "I fixed the parser.");
    assert.equal(session.title, "Fix parser bug");
    assert.equal(titleProvider.requests.length, 1);
    assert.equal(titleProvider.requests[0]?.model, "tiny");
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") assert.equal(done.session.title, "Fix parser bug");
    assert.equal(saves[saves.length - 1]?.title, "Fix parser bug");

    // Existing sessions keep their generated title; no second title request is made.
    const second = await runAgent(
      {
        provider: mainProvider,
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session,
        titleModel: { provider: titleProvider, model: "tiny" },
      },
      "now update the docs",
    );
    assert.equal(second.finalText, "Follow-up done.");
    assert.equal(session.title, "Fix parser bug");
    assert.equal(titleProvider.requests.length, 1);

    // Sessions with an explicit title are never renamed, even on the first prompt.
    const explicitSession = createSession({ cwd: "/", title: "Release plan" });
    const explicitTitleProvider = new ScriptedProvider([{ text: "Should not be used" }]);
    await runAgent(
      {
        provider: new ScriptedProvider([{ text: "ok" }]),
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session: explicitSession,
        titleModel: { provider: explicitTitleProvider, model: "tiny" },
      },
      "first prompt",
    );
    assert.equal(explicitSession.title, "Release plan");
    assert.equal(explicitTitleProvider.requests.length, 0);

    // A failing title model never fails the run; the derived title remains.
    const fallbackSession = createSession({ cwd: "/" });
    const failingTitleProvider = new ScriptedProvider([{ error: new Error("title model down") }]);
    const fallback = await runAgent(
      {
        provider: new ScriptedProvider([{ text: "all good" }]),
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session: fallbackSession,
        titleModel: { provider: failingTitleProvider, model: "tiny" },
      },
      "fallback title prompt",
    );
    assert.equal(fallback.finalText, "all good");
    assert.equal(fallbackSession.title, deriveTitle("fallback title prompt"));
  });
});

describe("smallModel integration", () => {
  it("resolves smallModel on the Node runtime and warns when misconfigured", async () => {
    const dir = await makeTempDir();
    try {
      const env = baseEnv({
        FREECODE_CONFIG_DIR: path.join(dir, "config"),
        FREECODE_DATA_DIR: path.join(dir, "data"),
      });
      const runtime = await createNodeRuntime({
        cwd: dir,
        config: { model: "mock/echo", smallModel: "mock/echo" },
        env,
      });
      try {
        assert.equal(runtime.titleModel?.model, "echo");
        assert.equal(runtime.titleModel?.provider.id, "mock");
        assert.deepEqual(runtime.warnings, []);
      } finally {
        await runtime.close();
      }

      const broken = await createNodeRuntime({
        cwd: dir,
        config: { model: "mock/echo", smallModel: "nope/none" },
        env,
      });
      try {
        assert.equal(broken.titleModel, undefined);
        assert.equal(broken.warnings.length, 1);
        assert.match(broken.warnings[0]!, /smallModel "nope\/none" unavailable/);
      } finally {
        await broken.close();
      }

      const badFile = path.join(dir, "bad-small-model.json");
      await fs.writeFile(badFile, JSON.stringify({ smallModel: 123 }), "utf8");
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badFile }),
        /"smallModel" must be a string/,
      );
    } finally {
      await removeTempDir(dir);
    }
  });

  it("generates a session title through the CLI and reuses it on follow-up runs", async () => {
    const dir = await makeTempDir();
    const project = path.join(dir, "project");
    await fs.mkdir(project, { recursive: true });
    const modelsSeen: string[] = [];
    const titleRequests: Array<{ tools?: unknown[]; system?: string }> = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
        tools?: unknown[];
      };
      const model = body.model ?? "";
      modelsSeen.push(model);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const system = body.messages?.find((message) => message.role === "system")?.content ?? "";
      if (model === "tiny") {
        titleRequests.push({ tools: body.tools, system });
        res.write(sseChunk({ choices: [{ delta: { content: "Fix parser bug" } }] }));
      } else {
        res.write(sseChunk({ choices: [{ delta: { content: "Done fixing parser." } }] }));
      }
      res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const configPath = path.join(dir, "config.json");
      await fs.writeFile(
        configPath,
        JSON.stringify({
          model: "fake/test-model",
          smallModel: "fake/tiny",
          provider: {
            fake: {
              type: "openai",
              baseURL: provider.url,
              apiKey: "fake-key",
              models: ["test-model", "tiny"],
            },
          },
        }),
        "utf8",
      );
      const env = baseEnv({
        HOME: path.join(dir, "home"),
        FREECODE_CONFIG_DIR: path.join(dir, "config-dir"),
        FREECODE_DATA_DIR: path.join(dir, "data-dir"),
      });
      const first = await runCli(
        ["run", "--config", configPath, "--json", "please fix the parser bug"],
        { cwd: project, env },
      );
      assert.equal(first.code, 0, first.stderr);
      assert.equal(first.stderr.trim(), "");
      const firstEvents = parseJsonLines(first.stdout);
      const done = firstEvents[firstEvents.length - 1];
      assert.equal(done?.type, "done");
      if (done?.type === "done") {
        assert.equal(done.finalText, "Done fixing parser.");
        assert.equal(done.session.title, "Fix parser bug");
      }
      assert.deepEqual(modelsSeen, ["test-model", "tiny"]);
      assert.equal(titleRequests.length, 1);
      assert.equal(titleRequests[0]?.tools?.length ?? 0, 0);
      assert.match(titleRequests[0]?.system ?? "", /session titles/i);

      const sessionsDir = path.join(dir, "data-dir", "sessions");
      const files = (await fs.readdir(sessionsDir)).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 1);
      const stored = JSON.parse(await fs.readFile(path.join(sessionsDir, files[0]!), "utf8")) as Session;
      assert.equal(stored.title, "Fix parser bug");

      const second = await runCli(
        ["run", "--config", configPath, "--json", "--continue", "follow up"],
        { cwd: project, env },
      );
      assert.equal(second.code, 0, second.stderr);
      const secondEvents = parseJsonLines(second.stdout);
      const secondDone = secondEvents[secondEvents.length - 1];
      assert.equal(secondDone?.type, "done");
      if (secondDone?.type === "done") assert.equal(secondDone.session.title, "Fix parser bug");
      assert.deepEqual(modelsSeen, ["test-model", "tiny", "test-model"]);
      assert.equal(titleRequests.length, 1);
    } finally {
      await provider.close();
      await removeTempDir(dir);
    }
  });

  it("streams and stores generated titles from the HTTP server", async () => {
    const dir = await makeTempDir();
    const server = await startServer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      config: { model: "mock/echo", smallModel: "mock/echo" },
      env: baseEnv(),
    });
    try {
      const create = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock/echo" }),
      });
      const created = (await create.json()) as { session: Session };
      assert.equal(created.session.title, "New session");

      const response = await fetch(`${server.url}/api/sessions/${created.session.id}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello server" }),
      });
      const events: AgentEvent[] = [];
      for await (const sse of parseSSE(response)) {
        if (sse.data) events.push(JSON.parse(sse.data) as AgentEvent);
      }
      const done = events[events.length - 1];
      assert.equal(done?.type, "done");
      if (done?.type === "done") assert.equal(done.session.title, "Mock response: User request");

      const reloaded = (await fetch(`${server.url}/api/sessions/${created.session.id}`).then(
        (res) => res.json(),
      )) as { session: Session };
      assert.equal(reloaded.session.title, "Mock response: User request");

      // Non-streaming prompts resolve the title before returning the session too.
      const syncCreate = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock/echo" }),
      });
      const syncSession = ((await syncCreate.json()) as { session: Session }).session;
      const sync = await fetch(`${server.url}/api/sessions/${syncSession.id}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "sync prompt", stream: false }),
      });
      const syncBody = (await sync.json()) as { session: Session; finalText: string };
      assert.equal(syncBody.finalText, "Mock response: sync prompt");
      assert.equal(syncBody.session.title, "Mock response: User request");
    } finally {
      await server.close();
      await removeTempDir(dir);
    }
  });

  it("generates session titles in browser local mode when a title model is set", async () => {
    const seenModels: string[] = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as { model?: string };
      const model = body.model ?? "";
      seenModels.push(model);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const text = model === "tiny" ? "Browser title wins" : "Local reply.";
      res.write(sseChunk({ choices: [{ delta: { content: text } }] }));
      res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      res.write("data: [DONE]\n\n");
      res.end();
    });
    try {
      const settings: WebSettings = {
        ...DEFAULT_SETTINGS,
        providerId: "custom-openai",
        providerType: "openai",
        modelId: "main-model",
        smallModel: "tiny",
        baseURL: provider.url,
        apiKey: "fake-key",
        autoApprove: true,
      };
      assert.equal(buildLocalConfig(settings).smallModel, "custom-openai/tiny");
      const workspace = new MemoryWorkspaceFs();
      const session = createSession({
        cwd: BROWSER_WORKSPACE_CWD,
        model: localModelRef(settings),
      });
      const savedTitles: string[] = [];
      const result = await runLocalAgent({
        settings,
        workspace,
        session,
        prompt: "a local browser prompt",
        onEvent: () => undefined,
        saveSession: async (updated) => {
          savedTitles.push(updated.title);
        },
      });
      assert.equal(result.finalText, "Local reply.");
      assert.equal(session.title, "Browser title wins");
      assert.equal(savedTitles[savedTitles.length - 1], "Browser title wins");
      assert.deepEqual(seenModels, ["main-model", "tiny"]);
    } finally {
      await provider.close();
    }
  });
});
