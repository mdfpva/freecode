import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FreeCodeConfig } from "../src/core/config.ts";
import { resolveProviderConfig } from "../src/core/config.ts";
import {
  fetchProviderModels,
  formatContextLength,
  formatDiscoveredModel,
} from "../src/core/model-catalog.ts";
import { discoverModelOptions } from "../src/node/models.ts";
import { discoverLocalModels } from "../src/web/local-agent.ts";
import { DEFAULT_SETTINGS } from "../src/web/settings.ts";
import { readRequestBody, startTestHttpServer } from "./helpers.ts";

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

describe("model catalog discovery", () => {
  it("parses OpenAI-compatible model lists with OpenRouter metadata and free markers", async () => {
    let seenPath = "";
    let seenMethod = "";
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server = await startTestHttpServer((req, res) => {
      seenPath = req.url ?? "";
      seenMethod = req.method ?? "";
      seenHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-sonnet-4.5",
              name: "Anthropic: Claude Sonnet 4.5",
              context_length: 200000,
              pricing: { prompt: "0.000003", completion: "0.000015" },
            },
            {
              id: "deepseek/deepseek-r1:free",
              name: "DeepSeek: R1 (free)",
              context_length: 163840,
              pricing: { prompt: "0", completion: "0" },
            },
            {
              id: "tiny/model",
              context_length: 8192,
              pricing: { prompt: "0.0000005", completion: "0.000001" },
            },
            { id: "anthropic/claude-sonnet-4.5", name: "duplicate entry" },
            { name: "missing id is skipped" },
            null,
          ],
        }),
      );
    });
    try {
      const config: FreeCodeConfig = {
        provider: {
          openrouter: {
            type: "openai",
            baseURL: `${server.url}/api/v1/`,
            apiKey: "or-secret",
            headers: { "X-Title": "FreeCode" },
          },
        },
      };
      const resolved = resolveProviderConfig(config, "openrouter", {});
      const models = await fetchProviderModels(resolved, { timeoutMs: 2000 });
      assert.equal(seenMethod, "GET");
      assert.equal(seenPath, "/api/v1/models");
      assert.equal(seenHeaders.authorization, "Bearer or-secret");
      assert.equal(seenHeaders["x-title"], "FreeCode");
      assert.equal(seenHeaders["anthropic-version"], undefined);
      assert.deepEqual(models, [
        {
          id: "anthropic/claude-sonnet-4.5",
          name: "Anthropic: Claude Sonnet 4.5",
          contextLength: 200000,
          promptPricePerMillion: 3,
          completionPricePerMillion: 15,
        },
        {
          id: "deepseek/deepseek-r1:free",
          name: "DeepSeek: R1 (free)",
          contextLength: 163840,
          promptPricePerMillion: 0,
          completionPricePerMillion: 0,
          free: true,
        },
        {
          id: "tiny/model",
          contextLength: 8192,
          promptPricePerMillion: 0.5,
          completionPricePerMillion: 1,
        },
      ]);
      assert.equal(
        formatDiscoveredModel(models[0]!),
        "$3 / $15 per 1M tokens · 200K context",
      );
      assert.equal(formatDiscoveredModel(models[1]!), "free · 164K context");
      assert.equal(formatDiscoveredModel(models[2]!), "$0.5 / $1 per 1M tokens · 8K context");
      assert.equal(formatDiscoveredModel({ id: "bare" }), "");
      assert.equal(formatContextLength(500), "500");
      assert.equal(formatContextLength(1024), "1K");
      assert.equal(formatContextLength(1_000_000), "1M");
    } finally {
      await server.close();
    }
  });

  it("marks zero-priced models as free and supports array payloads", async () => {
    const server = await startTestHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "local/free",
            contextLength: 32768,
            pricing: { prompt: 0, completion: 0 },
          },
          { id: "local/paid", pricing: { prompt: "0.000001", completion: "0.000002" } },
          { id: "local/unknown" },
        ]),
      );
    });
    try {
      const resolved = resolveProviderConfig(
        { provider: { local: { type: "openai", baseURL: server.url, models: ["local/free"] } } },
        "local",
        {},
      );
      const models = await fetchProviderModels(resolved);
      assert.deepEqual(
        models.map((model) => ({ id: model.id, free: model.free })),
        [
          { id: "local/free", free: true },
          { id: "local/paid", free: undefined },
          { id: "local/unknown", free: undefined },
        ],
      );
    } finally {
      await server.close();
    }
  });

  it("queries Anthropic /v1/models with Anthropic headers and handles mock", async () => {
    let seenPath = "";
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server = await startTestHttpServer((req, res) => {
      seenPath = req.url ?? "";
      seenHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", type: "model" },
            { id: "claude-haiku-4-5", type: "model" },
          ],
        }),
      );
    });
    try {
      const resolved = resolveProviderConfig(
        {
          provider: {
            anthropic: { type: "anthropic", baseURL: server.url, apiKey: "sk-ant-test" },
          },
        },
        "anthropic",
        {},
      );
      const models = await fetchProviderModels(resolved);
      assert.equal(seenPath, "/v1/models?limit=1000");
      assert.equal(seenHeaders["x-api-key"], "sk-ant-test");
      assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
      assert.equal(seenHeaders["anthropic-dangerous-direct-browser-access"], "true");
      assert.equal(seenHeaders.authorization, undefined);
      assert.deepEqual(models, [
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        { id: "claude-haiku-4-5" },
      ]);
    } finally {
      await server.close();
    }

    const mock = await fetchProviderModels(resolveProviderConfig({}, "mock", {}));
    assert.deepEqual(mock, [{ id: "echo", name: "Offline mock provider", free: true }]);
  });

  it("reports missing base URLs, HTTP errors, invalid payloads, timeouts, and aborts", async () => {
    const noBase = resolveProviderConfig(
      { provider: { broken: { type: "openai", baseURL: "http://127.0.0.1:1" } } },
      "broken",
      {},
    );
    noBase.baseURL = undefined;
    await assert.rejects(() => fetchProviderModels(noBase), /has no base URL/);

    const server = await startTestHttpServer(async (req, res) => {
      const url = req.url ?? "";
      if (url.includes("/error")) {
        await readRequestBody(req);
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (url.includes("/invalid")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{not json");
        return;
      }
      // /hang: never respond; the client timeout/abort must settle the request.
    });
    try {
      const config = (path: string): FreeCodeConfig => ({
        provider: {
          local: { type: "openai", baseURL: `${server.url}/${path}`, apiKey: "k" },
        },
      });
      await assert.rejects(
        () => fetchProviderModels(resolveProviderConfig(config("error"), "local", {})),
        /local API error \(401\): .*Invalid API key/,
      );
      await assert.rejects(
        () => fetchProviderModels(resolveProviderConfig(config("invalid"), "local", {})),
        /invalid model list/,
      );
      await assert.rejects(
        () => fetchProviderModels(resolveProviderConfig(config("hang"), "local", {}), { timeoutMs: 40 }),
        /model discovery timed out after 0s/,
      );

      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        () =>
          fetchProviderModels(resolveProviderConfig(config("hang"), "local", {}), {
            signal: preAborted.signal,
          }),
        isAbortError,
      );

      const controller = new AbortController();
      const pending = fetchProviderModels(resolveProviderConfig(config("hang"), "local", {}), {
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 15);
      await assert.rejects(() => pending, isAbortError);
    } finally {
      await server.close();
    }
  });

  it("discovers configured providers, applies free filtering, and turns failures into warnings", async () => {
    const seen: Record<string, { authorization?: string; path: string }> = {};
    const server = await startTestHttpServer((req, res) => {
      const url = req.url ?? "";
      seen[url] = {
        path: url,
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      };
      if (url.startsWith("/bad")) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (url.startsWith("/preset")) {
        res.end(JSON.stringify({ data: [{ id: "gpt-discovered" }] }));
        return;
      }
      res.end(
        JSON.stringify({
          data: [
            {
              id: "paid/model",
              name: "Paid Model",
              context_length: 128000,
              pricing: { prompt: "0.000001", completion: "0.000002" },
            },
            {
              id: "x:free",
              name: "Free Model",
              context_length: 64000,
              pricing: { prompt: "0", completion: "0" },
            },
          ],
        }),
      );
    });
    try {
      const config: FreeCodeConfig = {
        model: "good/x:free",
        provider: {
          good: { type: "openai", baseURL: `${server.url}/good`, apiKey: "good-key" },
          bad: { type: "openai", baseURL: `${server.url}/bad`, apiKey: "bad-key" },
          // A preset with an overridden base URL but no API key in env.
          openai: { baseURL: `${server.url}/preset` },
        },
      };
      const result = await discoverModelOptions(config, {});
      assert.deepEqual(
        result.models.map((model) => ({
          ref: model.ref,
          source: model.source,
          free: model.free,
          isDefault: model.isDefault,
          name: model.name,
          contextLength: model.contextLength,
          promptPricePerMillion: model.promptPricePerMillion,
        })),
        [
          {
            ref: "openai/gpt-discovered",
            source: "discovered",
            free: undefined,
            isDefault: false,
            name: undefined,
            contextLength: undefined,
            promptPricePerMillion: undefined,
          },
          {
            ref: "good/paid/model",
            source: "discovered",
            free: undefined,
            isDefault: false,
            name: "Paid Model",
            contextLength: 128000,
            promptPricePerMillion: 1,
          },
          {
            ref: "good/x:free",
            source: "discovered",
            free: true,
            isDefault: true,
            name: "Free Model",
            contextLength: 64000,
            promptPricePerMillion: 0,
          },
        ],
      );
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0]!, /^bad: bad API error \(500\): .*boom/);
      // Unconfigured presets without credentials (including Ollama) are never contacted.
      assert.deepEqual(Object.keys(seen).sort(), ["/bad/models", "/good/models", "/preset/models"]);

      const freeOnly = await discoverModelOptions(config, {}, { freeOnly: true });
      assert.deepEqual(
        freeOnly.models.map((model) => model.ref),
        ["good/x:free"],
      );

      // Explicit providers are queried even without credentials (public catalogs).
      const explicit = await discoverModelOptions(config, {}, { provider: "openai" });
      assert.deepEqual(
        explicit.models.map((model) => model.ref),
        ["openai/gpt-discovered"],
      );
      assert.equal(explicit.warnings.length, 0);
      assert.equal(seen["/preset/models"]?.authorization, undefined);

      // Unknown explicit providers reject instead of becoming warnings.
      await assert.rejects(
        () => discoverModelOptions(config, {}, { provider: "does-not-exist" }),
        /Unknown provider/,
      );

      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () => discoverModelOptions(config, {}, { signal: controller.signal }),
        isAbortError,
      );
    } finally {
      await server.close();
    }
  });

  it("discovers local-mode browser models without requiring a configured model", async () => {
    const seen: Array<{ path: string; authorization?: string; apiKey?: string; anthropic?: string }> = [];
    const server = await startTestHttpServer((req, res) => {
      const url = req.url ?? "";
      seen.push({
        path: url,
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        apiKey: typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
        anthropic: typeof req.headers["anthropic-version"] === "string" ? req.headers["anthropic-version"] : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("limit=")) {
        res.end(
          JSON.stringify({
            data: [{ id: "claude-custom", display_name: "Claude Custom" }],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          data: [
            { id: "paid", context_length: 8192, pricing: { prompt: "0.000002", completion: "0.000004" } },
            { id: "free:free", pricing: { prompt: "0", completion: "0" } },
          ],
        }),
      );
    });
    try {
      const custom = {
        ...DEFAULT_SETTINGS,
        providerId: "custom-openai",
        providerType: "openai" as const,
        modelId: "unvalidated-model-id",
        baseURL: `${server.url}/v1`,
        apiKey: "browser-key",
      };
      const models = await discoverLocalModels(custom);
      assert.equal(seen[0]?.path, "/v1/models");
      assert.equal(seen[0]?.authorization, "Bearer browser-key");
      assert.equal(models.length, 2);
      assert.equal(models[0]?.promptPricePerMillion, 2);
      assert.equal(models[1]?.free, true);

      const anthropic = {
        ...DEFAULT_SETTINGS,
        providerId: "custom-anthropic",
        providerType: "anthropic" as const,
        modelId: "",
        baseURL: server.url,
        apiKey: "anthropic-key",
      };
      const claudeModels = await discoverLocalModels(anthropic);
      assert.equal(seen[1]?.path, "/v1/models?limit=1000");
      assert.equal(seen[1]?.apiKey, "anthropic-key");
      assert.equal(seen[1]?.anthropic, "2023-06-01");
      assert.deepEqual(claudeModels, [{ id: "claude-custom", name: "Claude Custom" }]);

      const mockModels = await discoverLocalModels(DEFAULT_SETTINGS);
      assert.deepEqual(mockModels, [{ id: "echo", name: "Offline mock provider", free: true }]);

      await assert.rejects(
        () =>
          discoverLocalModels({
            ...custom,
            baseURL: "",
            modelId: "",
          }),
        /Base URL is required for Custom OpenAI-compatible/,
      );
    } finally {
      await server.close();
    }
  });
});
