import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { AgentEvent, PermissionRequest, Session } from "../src/core/types.ts";
import { createSession } from "../src/core/session.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { startServer, type RunningServer } from "../src/node/server.ts";
import {
  BROWSER_WORKSPACE_CWD,
  createLocalProvider,
  discoverLocalModels,
  runLocalAgent,
} from "../src/web/local-agent.ts";
import {
  BrowserSessionStore,
  loadBrowserWorkspace,
  persistBrowserWorkspace,
} from "../src/web/browser-store.ts";
import {
  DEFAULT_SETTINGS,
  WEB_PROVIDER_CHOICES,
  buildLocalConfig,
  getProviderChoice,
  loadSettings,
  localModelRef,
  saveSettings,
  validateLocalSettings,
  type WebSettings,
} from "../src/web/settings.ts";
import { safeStorage } from "../src/web/storage.ts";
import {
  createRemoteSession,
  deleteRemoteSession,
  fetchRemoteInfo,
  fetchRemoteSession,
  listRemoteSessions,
  promptRemote,
  refreshRemoteModels,
} from "../src/web/remote.ts";
import {
  applyWebLoginDraft,
  clearPendingWebLogin,
  handleOpenRouterCallback,
  startOpenRouterWebLogin,
  type PendingWebOAuth,
} from "../src/web/oauth.ts";
import {
  collect,
  makeTempDir,
  readRequestBody,
  removeTempDir,
  sseChunk,
  startTestHttpServer,
  type TestHttpServer,
} from "./helpers.ts";

function settingsWith(overrides: Partial<WebSettings>): WebSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

describe("web settings helpers", () => {
  it("maps providers and falls back to mock for unknown ids", () => {
    const ids = WEB_PROVIDER_CHOICES.map((choice) => choice.id);
    for (const expected of [
      "anthropic",
      "openai",
      "openrouter",
      "deepseek",
      "groq",
      "mistral",
      "xai",
      "ollama",
      "mock",
      "custom-openai",
      "custom-anthropic",
    ]) {
      assert.ok(ids.includes(expected), `missing web provider choice ${expected}`);
    }
    assert.equal(getProviderChoice("openai").type, "openai");
    assert.equal(getProviderChoice("custom-openai").needsBaseURL, true);
    assert.equal(getProviderChoice("does-not-exist").id, "mock");
  });

  it("discovers live models for local-mode settings with provider headers", async () => {
    const seen: Array<{ path: string; authorization?: string }> = [];
    const catalogServer = await startTestHttpServer((req, res) => {
      seen.push({
        path: req.url ?? "",
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "paid-model",
              name: "Paid Model",
              context_length: 128000,
              pricing: { prompt: "0.000002", completion: "0.000004" },
            },
            {
              id: "free-model:free",
              name: "Free Model",
              context_length: 32000,
              pricing: { prompt: "0", completion: "0" },
            },
          ],
        }),
      );
    });
    try {
      const custom = settingsWith({
        providerId: "custom-openai",
        providerType: "openai",
        modelId: "",
        baseURL: `${catalogServer.url}/v1`,
        apiKey: "browser-key",
      });
      const models = await discoverLocalModels(custom);
      assert.equal(seen[0]?.path, "/v1/models");
      assert.equal(seen[0]?.authorization, "Bearer browser-key");
      assert.deepEqual(
        models.map((model) => ({
          id: model.id,
          name: model.name,
          contextLength: model.contextLength,
          promptPricePerMillion: model.promptPricePerMillion,
          completionPricePerMillion: model.completionPricePerMillion,
          free: model.free,
        })),
        [
          {
            id: "paid-model",
            name: "Paid Model",
            contextLength: 128000,
            promptPricePerMillion: 2,
            completionPricePerMillion: 4,
            free: undefined,
          },
          {
            id: "free-model:free",
            name: "Free Model",
            contextLength: 32000,
            promptPricePerMillion: 0,
            completionPricePerMillion: 0,
            free: true,
          },
        ],
      );

      const mock = await discoverLocalModels(DEFAULT_SETTINGS);
      assert.deepEqual(mock, [{ id: "echo", name: "Offline mock provider", free: true }]);

      await assert.rejects(
        () => discoverLocalModels({ ...custom, baseURL: "" }),
        /Base URL is required for Custom OpenAI-compatible/,
      );
    } finally {
      await catalogServer.close();
    }
  });

  it("builds and round-trips multi-key local settings", () => {
    const multi = settingsWith({
      providerId: "openrouter",
      providerType: "openai",
      modelId: "anthropic/claude-sonnet-4.5",
      apiKey: "sk-primary",
      extraApiKeys: "sk-primary\nsk-work\nsk-team\nsk-work\n",
    });
    saveSettings(multi);
    assert.deepEqual(loadSettings(), multi);
    const config = buildLocalConfig(multi);
    assert.deepEqual(config.provider?.openrouter, {
      type: "openai",
      apiKey: "sk-primary",
      accounts: [{ apiKey: "sk-work" }, { apiKey: "sk-team" }],
    });
    assert.doesNotThrow(() => validateLocalSettings(multi));

    const applied = applyWebLoginDraft(
      multi,
      "sk-signed-in",
      {
        mode: "local",
        modelId: "openai/gpt-4.1",
        smallModel: "openai/gpt-4.1-mini",
        baseURL: "https://openrouter.ai/api/v1",
        extraApiKeys: "sk-backup",
      },
    );
    assert.equal(applied.providerId, "openrouter");
    assert.equal(applied.apiKey, "sk-signed-in");
    assert.equal(applied.modelId, "openai/gpt-4.1");
    assert.equal(applied.smallModel, "openai/gpt-4.1-mini");
    assert.equal(applied.extraApiKeys, "sk-backup");
    assert.deepEqual(buildLocalConfig(applied).provider?.openrouter?.accounts, [{ apiKey: "sk-backup" }]);
    saveSettings(DEFAULT_SETTINGS);
  });

  it("handles browser OAuth callback state and key exchange", async () => {
    clearPendingWebLogin();
    const exchangeServer = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      assert.equal(body.code, "browser-code");
      assert.equal(body.code_challenge_method, "S256");
      assert.equal(typeof body.code_verifier, "string");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ key: "sk-browser-key" }));
    });
    try {
      const draft = {
        mode: "local" as const,
        modelId: "anthropic/claude-sonnet-4.5",
        smallModel: "",
        baseURL: "",
        extraApiKeys: "sk-backup",
      };
      const started = await startOpenRouterWebLogin({
        callbackUrl: "https://app.example/",
        authUrl: "https://auth.example/auth",
        draft,
        state: "fixed-state",
      });
      const auth = new URL(started.authUrl);
      assert.equal(auth.searchParams.get("callback_url"), "https://app.example/");
      assert.equal(auth.searchParams.get("state"), "fixed-state");

      const completed = await handleOpenRouterCallback(
        "?code=browser-code&state=fixed-state",
        { exchangeUrl: exchangeServer.url },
      );
      assert.equal(completed?.key, "sk-browser-key");
      assert.deepEqual(completed?.draft, draft);

      await assert.rejects(
        () => handleOpenRouterCallback("?code=late&state=fixed-state", { exchangeUrl: exchangeServer.url }),
        /expired or was started in another browser/,
      );
      clearPendingWebLogin();

      await startOpenRouterWebLogin({
        callbackUrl: "https://app.example/",
        authUrl: "https://auth.example/auth",
        draft,
        state: "good-state",
      });
      await assert.rejects(
        () => handleOpenRouterCallback("?code=x&state=bad-state", { exchangeUrl: exchangeServer.url }),
        /state did not match/,
      );
      await assert.rejects(
        () => handleOpenRouterCallback("?error=access_denied&error_description=No&state=good-state"),
        /access_denied \(No\)/,
      );
      assert.equal(await handleOpenRouterCallback("?mode=local"), null);
      clearPendingWebLogin();
    } finally {
      await exchangeServer.close();
    }
  });

  it("round-trips settings and ignores corrupted storage", () => {
    const custom = settingsWith({
      mode: "remote",
      providerId: "custom-openai",
      providerType: "openai",
      modelId: "my-model",
      baseURL: "http://127.0.0.1:8000/v1",
      apiKey: "secret-key",
      serverUrl: "http://server.test:4096",
      token: "tok",
      remoteCwd: "/work",
      remoteModel: "openai/gpt-4.1",
      autoApprove: true,
      planMode: true,
    });
    saveSettings(custom);
    assert.deepEqual(loadSettings(), custom);
    // The stored provider type always follows the provider choice.
    saveSettings({ ...custom, providerType: "anthropic" });
    assert.equal(loadSettings().providerType, "openai");

    saveSettings(DEFAULT_SETTINGS);
    safeStorage.set("freecode.settings.v1", "{not json");
    assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
    safeStorage.set(
      "freecode.settings.v1",
      JSON.stringify({
        mode: "bogus",
        providerId: "openai",
        providerType: "bogus",
        modelId: 42,
        autoApprove: "yes",
        unknownField: true,
      }),
    );
    const sanitized = loadSettings();
    assert.equal(sanitized.mode, "local");
    assert.equal(sanitized.providerId, "openai");
    assert.equal(sanitized.providerType, "openai");
    assert.equal(sanitized.modelId, "echo");
    assert.equal(sanitized.autoApprove, false);
    assert.equal("unknownField" in sanitized, false);
    saveSettings(DEFAULT_SETTINGS);
  });

  it("builds local configs and validates provider requirements", () => {
    const mock = settingsWith({});
    assert.equal(localModelRef(mock), "mock/echo");
    assert.deepEqual(buildLocalConfig(mock), {
      model: "mock/echo",
      provider: { mock: { type: "mock" } },
    });
    assert.doesNotThrow(() => validateLocalSettings(mock));

    assert.throws(
      () => validateLocalSettings(settingsWith({ modelId: "   " })),
      /Model ID is empty/,
    );

    const openaiNoKey = settingsWith({
      providerId: "openai",
      providerType: "openai",
      modelId: "gpt-4.1",
      baseURL: "  ",
      apiKey: " ",
    });
    assert.equal(localModelRef(openaiNoKey), "openai/gpt-4.1");
    assert.deepEqual(buildLocalConfig(openaiNoKey), {
      model: "openai/gpt-4.1",
      provider: { openai: { type: "openai" } },
    });
    assert.throws(() => validateLocalSettings(openaiNoKey), /API key is required for OpenAI/);

    const openaiWithKey = settingsWith({
      providerId: "openai",
      providerType: "openai",
      modelId: "gpt-4.1",
      apiKey: "  sk-test  ",
      baseURL: " https://proxy.example/v1 ",
    });
    assert.doesNotThrow(() => validateLocalSettings(openaiWithKey));
    assert.deepEqual(buildLocalConfig(openaiWithKey), {
      model: "openai/gpt-4.1",
      provider: {
        openai: { type: "openai", baseURL: "https://proxy.example/v1", apiKey: "sk-test" },
      },
    });

    const customNoUrl = settingsWith({
      providerId: "custom-openai",
      providerType: "openai",
      modelId: "local-model",
      baseURL: "",
      apiKey: "",
    });
    assert.throws(() => validateLocalSettings(customNoUrl), /Base URL is required/);
    assert.doesNotThrow(() =>
      validateLocalSettings({ ...customNoUrl, baseURL: "http://127.0.0.1:1234/v1" }),
    );
    const customAnthropic = settingsWith({
      providerId: "custom-anthropic",
      providerType: "anthropic",
      modelId: "claude-local",
      baseURL: "http://127.0.0.1:1234",
    });
    assert.doesNotThrow(() => validateLocalSettings(customAnthropic));

    const ollama = settingsWith({
      providerId: "ollama",
      providerType: "openai",
      modelId: "llama3.2",
    });
    assert.doesNotThrow(() => validateLocalSettings(ollama));
  });
});

describe("browser session store and workspace", () => {
  it("creates, lists, loads, and deletes sessions in local storage", async () => {
    const store = new BrowserSessionStore();
    const first = await store.create({ cwd: "/", model: "mock/echo", title: "First" });
    const second = await store.create({ cwd: "/work", title: "Second" });
    assert.equal(first.cwd, "/");
    assert.equal(first.model, "mock/echo");
    assert.equal(first.provider, "mock");
    assert.equal(second.cwd, "/work");

    first.title = "First updated";
    first.messages.push({ role: "user", content: "hello" });
    first.updatedAt = new Date(Date.now() + 60_000).toISOString();
    await store.save(first);

    const loaded = await store.load(first.id);
    assert.equal(loaded?.title, "First updated");
    assert.equal(loaded?.messages.length, 1);
    assert.equal(await store.load("ses_missing"), null);

    const summaries = await store.list();
    const ids = summaries.map((summary) => summary.id);
    assert.ok(ids.indexOf(first.id) < ids.indexOf(second.id));
    assert.equal(summaries.find((summary) => summary.id === first.id)?.messageCount, 1);

    const latestAll = await store.latest();
    assert.equal(latestAll?.id, first.id);
    const latestRoot = await store.latest("/");
    assert.equal(latestRoot?.id, first.id);
    const latestWork = await store.latest("/work");
    assert.equal(latestWork?.id, second.id);
    assert.equal(await store.latest("/nowhere"), null);

    assert.equal(await store.delete(first.id), true);
    assert.equal(await store.delete(first.id), false);
    assert.equal(await store.load(first.id), null);
    await store.delete(second.id);
  });

  it("skips corrupted session entries and fills missing cwd", async () => {
    const store = new BrowserSessionStore();
    safeStorage.set("freecode.session.ses_corrupt", "{oops");
    safeStorage.set("freecode.session.ses_array", "[]");
    const valid = await store.create({ title: "No cwd check" });
    const raw = JSON.parse(safeStorage.get(`freecode.session.${valid.id}`)!) as Session;
    delete (raw as Partial<Session>).cwd;
    safeStorage.set(`freecode.session.${valid.id}`, JSON.stringify(raw));
    const loaded = await store.load(valid.id);
    assert.equal(loaded?.cwd, "/");
    assert.equal(await store.load("ses_corrupt"), null);
    assert.equal(await store.load("ses_array"), null);
    const ids = (await store.list()).map((summary) => summary.id);
    assert.ok(ids.includes(valid.id));
    assert.ok(!ids.includes("ses_corrupt"));
    await store.delete(valid.id);
    safeStorage.remove("freecode.session.ses_corrupt");
    safeStorage.remove("freecode.session.ses_array");
  });

  it("persists and reloads browser workspace snapshots", () => {
    const workspace = new MemoryWorkspaceFs({
      "/README.md": "# Browser workspace\n",
      "/src/index.ts": "export const x = 1;\n",
    });
    persistBrowserWorkspace(workspace);
    const loaded = loadBrowserWorkspace();
    assert.deepEqual(loaded.snapshot(), {
      "/README.md": "# Browser workspace\n",
      "/src/index.ts": "export const x = 1;\n",
    });

    safeStorage.set("freecode.workspace.v1", "not-json");
    assert.deepEqual(loadBrowserWorkspace().snapshot(), {});

    safeStorage.set("freecode.workspace.v1", JSON.stringify({ "/ok.txt": "ok", "/bad.txt": 42 }));
    assert.deepEqual(loadBrowserWorkspace().snapshot(), { "/ok.txt": "ok" });
    safeStorage.remove("freecode.workspace.v1");
  });
});

describe("browser local agent", () => {
  it("creates a provider from settings and runs prompts with the mock provider", async () => {
    const provider = createLocalProvider(DEFAULT_SETTINGS);
    assert.equal(provider.id, "mock");
    const streamEvents = await collect(
      provider.stream({
        model: "echo",
        system: "",
        messages: [{ role: "user", content: "ping" }],
        tools: [],
      }),
    );
    assert.deepEqual(streamEvents, [
      { type: "text", text: "Mock response: ping" },
      { type: "done", finishReason: "stop" },
    ]);

    const workspace = new MemoryWorkspaceFs({ "/example.txt": "hello\n" });
    const session = createSession({ cwd: BROWSER_WORKSPACE_CWD, model: "mock/echo" });
    const events: AgentEvent[] = [];
    const saves: Session[] = [];
    const result = await runLocalAgent({
      settings: DEFAULT_SETTINGS,
      workspace,
      session,
      prompt: "hello browser",
      onEvent: (event) => {
        events.push(event);
      },
      saveSession: async (updated) => {
        saves.push(structuredClone(updated));
      },
    });
    assert.equal(result.finalText, "Mock response: hello browser");
    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.session.cwd, "/");
    assert.equal(result.session.model, "mock/echo");
    assert.equal(result.session.provider, "mock");
    assert.deepEqual(
      result.session.messages.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.deepEqual(
      events.map((event) => event.type),
      ["user-message", "step-start", "text-delta", "assistant-message", "step-finish", "done"],
    );
    assert.ok(saves.length >= 2);
  });

  it("uses browser-safe tools through a custom OpenAI-compatible provider with permissions", async () => {
    let writeCalls = 0;
    let callCount = 0;
    const fakeServer: TestHttpServer = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      callCount++;
      const messages = body.messages ?? [];
      const hasToolResult = messages.some((message) => message.role === "tool");
      const toolResultText = messages.find((message) => message.role === "tool")?.content ?? "";
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!hasToolResult) {
        writeCalls++;
        const callId = `call_write_${writeCalls}`;
        res.write(sseChunk({ choices: [{ delta: { content: "Writing the notes file." } }] }));
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: callId,
                      type: "function",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "notes/hello.md",
                          content: `hello from browser #${writeCalls}\n`,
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
        const denied = /Permission denied/.test(toolResultText);
        res.write(
          sseChunk({
            choices: [{ delta: { content: denied ? "The write was denied." : "File written." } }],
          }),
        );
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    try {
      const customSettings = settingsWith({
        providerId: "custom-openai",
        providerType: "openai",
        modelId: "local-model",
        baseURL: fakeServer.url,
        apiKey: "fake-key",
      });

      // 1. Auto-approve lets the write succeed and the workspace receives the file.
      const workspace = new MemoryWorkspaceFs();
      const autoSession = createSession({ cwd: BROWSER_WORKSPACE_CWD, model: localModelRef(customSettings) });
      const autoEvents: AgentEvent[] = [];
      const autoResult = await runLocalAgent({
        settings: { ...customSettings, autoApprove: true },
        workspace,
        session: autoSession,
        prompt: "save notes",
        onEvent: (event) => autoEvents.push(event),
        saveSession: async () => undefined,
      });
      assert.equal(autoResult.finalText, "File written.");
      assert.equal(autoResult.stoppedReason, "completed");
      assert.equal(
        await workspace.readFile("/notes/hello.md"),
        "hello from browser #1\n",
      );
      assert.deepEqual(
        autoEvents.map((event) => event.type),
        [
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
        ],
      );

      // 2. With auto-approve off, the inline permission callback is consulted; denial blocks the write.
      const deniedWorkspace = new MemoryWorkspaceFs();
      const requests: PermissionRequest[] = [];
      const deniedSession = createSession({ cwd: BROWSER_WORKSPACE_CWD });
      const deniedEvents: AgentEvent[] = [];
      const denied = await runLocalAgent({
        settings: customSettings,
        workspace: deniedWorkspace,
        session: deniedSession,
        prompt: "save notes",
        askPermission: async (request) => {
          requests.push(request);
          return false;
        },
        onEvent: (event) => deniedEvents.push(event),
        saveSession: async () => undefined,
      });
      assert.equal(denied.finalText, "The write was denied.");
      assert.equal(requests.length, 1);
      assert.deepEqual(
        { kind: requests[0]!.kind, tool: requests[0]!.tool, summary: requests[0]!.summary },
        { kind: "edit", tool: "write", summary: "notes/hello.md" },
      );
      assert.deepEqual(deniedWorkspace.snapshot(), {});
      assert.equal(deniedEvents.some((event) => event.type === "permission-denied"), true);

      // 3. Approval writes the file.
      const approvedWorkspace = new MemoryWorkspaceFs();
      let approvalRequests = 0;
      const approved = await runLocalAgent({
        settings: customSettings,
        workspace: approvedWorkspace,
        session: createSession({ cwd: BROWSER_WORKSPACE_CWD }),
        prompt: "save notes",
        askPermission: async () => {
          approvalRequests++;
          return true;
        },
        onEvent: () => undefined,
        saveSession: async () => undefined,
      });
      assert.equal(approvalRequests, 1);
      assert.equal(approved.finalText, "File written.");
      assert.equal(await approvedWorkspace.readFile("/notes/hello.md"), "hello from browser #3\n");

      // 4. Plan mode blocks edits even with auto-approve enabled.
      const planWorkspace = new MemoryWorkspaceFs();
      const planned = await runLocalAgent({
        settings: { ...customSettings, autoApprove: true, planMode: true },
        workspace: planWorkspace,
        session: createSession({ cwd: BROWSER_WORKSPACE_CWD }),
        prompt: "save notes",
        onEvent: () => undefined,
        saveSession: async () => undefined,
      });
      assert.equal(planned.finalText, "The write was denied.");
      assert.deepEqual(planWorkspace.snapshot(), {});
      assert.ok(callCount >= 8, "fake provider should have been called for every step");

      // 5. Persisted workspace snapshots survive a reload.
      persistBrowserWorkspace(workspace);
      assert.deepEqual(loadBrowserWorkspace().snapshot(), {
        "/notes/hello.md": "hello from browser #1\n",
      });
      safeStorage.remove("freecode.workspace.v1");
    } finally {
      await fakeServer.close();
    }
  });
});

describe("web remote client", () => {
  it("talks to a FreeCode server: info, sessions, streaming prompts, and auth", async () => {
    const tempDir = await makeTempDir("freecode-web-remote-");
    const projectDir = path.join(tempDir, "project");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(projectDir, { recursive: true });
    let server: RunningServer | undefined;
    try {
      const token = "remote-secret";
      server = await startServer({
        cwd: projectDir,
        port: 0,
        host: "127.0.0.1",
        token,
        config: { model: "mock/echo" },
        env: { FREECODE_DATA_DIR: path.join(tempDir, "data") },
      });

      const info = await fetchRemoteInfo(server.url, token);
      assert.equal(info.name, "freecode");
      assert.equal(info.cwd, projectDir);
      assert.equal(info.defaultModel, "mock/echo");
      assert.ok(info.models.some((model) => model.ref === "mock/echo" && model.isDefault === true));

      await assert.rejects(() => fetchRemoteInfo(server!.url, "wrong-token"), /Unauthorized/);
      await assert.rejects(() => fetchRemoteInfo(server!.url, ""), /Unauthorized/);

      const refreshed = await refreshRemoteModels(server.url, token, { provider: "mock" });
      assert.equal(refreshed.refreshed, true);
      assert.equal(refreshed.provider, "mock");
      assert.equal(refreshed.freeOnly, false);
      assert.deepEqual(refreshed.warnings, []);
      assert.deepEqual(
        refreshed.models.map((model) => ({
          ref: model.ref,
          source: model.source,
          free: model.free,
          available: model.available,
          isDefault: model.isDefault,
        })),
        [
          {
            ref: "mock/echo",
            source: "discovered",
            free: true,
            available: true,
            isDefault: true,
          },
        ],
      );
      const refreshedFree = await refreshRemoteModels(server.url, token, {
        provider: "mock",
        free: true,
      });
      assert.equal(refreshedFree.freeOnly, true);
      assert.deepEqual(
        refreshedFree.models.map((model) => model.ref),
        ["mock/echo"],
      );
      await assert.rejects(
        () => refreshRemoteModels(server!.url, token, { provider: "missing" }),
        /Unknown provider/,
      );
      await assert.rejects(
        () => refreshRemoteModels(server!.url, "wrong-token", { provider: "mock" }),
        /Unauthorized/,
      );

      const created = await createRemoteSession(server.url, token, {
        title: "Remote chat",
        model: "mock/echo",
      });
      assert.equal(created.title, "Remote chat");
      assert.equal(created.cwd, projectDir);

      const summaries = await listRemoteSessions(server.url, token);
      assert.ok(summaries.some((summary) => summary.id === created.id));

      const fetched = await fetchRemoteSession(server.url, token, created.id);
      assert.equal(fetched.id, created.id);

      const events: AgentEvent[] = [];
      const result = await promptRemote({
        serverUrl: server.url,
        token,
        sessionId: created.id,
        prompt: "hello remote",
        auto: true,
        onEvent: (event) => events.push(event),
      });
      assert.equal(result.finalText, "Mock response: hello remote");
      assert.equal(result.stoppedReason, "completed");
      assert.equal(result.session?.messages.length, 2);
      assert.deepEqual(
        events.map((event) => event.type),
        ["user-message", "step-start", "text-delta", "assistant-message", "step-finish", "done"],
      );

      const reloaded = await fetchRemoteSession(server.url, token, created.id);
      assert.equal(reloaded.messages.length, 2);
      assert.equal(reloaded.title, "Remote chat");

      await deleteRemoteSession(server.url, token, created.id);
      await assert.rejects(() => fetchRemoteSession(server!.url, token, created.id), /Session not found/);
      await assert.rejects(() => listRemoteSessions("", token), /Server URL is empty/);
    } finally {
      await server?.close();
      await removeTempDir(tempDir);
    }
  });
});
