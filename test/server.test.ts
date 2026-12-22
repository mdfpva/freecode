import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, type RunningServer } from "../src/node/server.ts";
import { parseSSE } from "../src/core/sse.ts";
import type { AgentEvent, Session } from "../src/core/types.ts";
import {
  makeTempDir,
  readRequestBody,
  removeTempDir,
  sleep,
  sseChunk,
  startTestHttpServer,
  waitFor,
  type TestHttpServer,
} from "./helpers.ts";

const distWebIndex = fileURLToPath(new URL("../dist/web/index.html", import.meta.url));

async function jsonRequest(
  url: string,
  options: RequestInit & { token?: string } = {},
): Promise<{ status: number; data: Record<string, unknown>; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers as Record<string, string> | undefined) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(url, { ...options, headers });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data, headers: response.headers };
}

describe("FreeCode HTTP server", () => {
  let tempDir: string;
  let projectDir: string;
  let dataDir: string;
  let server: RunningServer;
  const token = "test-secret-token";

  before(async () => {
    tempDir = await makeTempDir("freecode-server-");
    projectDir = path.join(tempDir, "project");
    dataDir = path.join(tempDir, "data");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, "README.md"), "# Demo project\n", "utf8");
    server = await startServer({
      cwd: projectDir,
      port: 0,
      host: "127.0.0.1",
      token,
      cors: true,
      config: {
        model: "mock/echo",
        permission: { edit: "deny" },
      },
      env: { FREECODE_DATA_DIR: dataDir },
    });
  });

  after(async () => {
    await server.close();
    await removeTempDir(tempDir);
  });

  it("serves health checks without authentication", async () => {
    const response = await jsonRequest(`${server.url}/health`);
    assert.equal(response.status, 200);
    assert.equal(response.data.status, "ok");
    assert.equal(response.data.name, "freecode");
    assert.match(String(response.data.version), /^\d+\.\d+\.\d+$/);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
  });

  it("enforces bearer token auth for API routes", async () => {
    const missing = await jsonRequest(`${server.url}/api/info`);
    assert.equal(missing.status, 401);
    assert.equal(missing.data.error, "Unauthorized");
    const wrong = await jsonRequest(`${server.url}/api/info`, { token: "wrong" });
    assert.equal(wrong.status, 401);
    const ok = await jsonRequest(`${server.url}/api/info`, { token });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.name, "freecode");
    assert.equal(ok.data.cwd, projectDir);
    assert.equal(ok.data.defaultModel, "mock/echo");
    assert.ok(Array.isArray(ok.data.models));
    assert.ok((ok.data.models as Array<{ ref: string }>).some((model) => model.ref === "mock/echo"));

    const preflight = await fetch(`${server.url}/api/info`, {
      method: "OPTIONS",
      headers: { origin: "https://example.test", "access-control-request-method": "GET" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/);
  });

  it("lists models and tools", async () => {
    const models = await jsonRequest(`${server.url}/api/models`, { token });
    assert.equal(models.status, 200);
    const list = models.data.models as Array<{ ref: string; isDefault: boolean; available: boolean }>;
    assert.equal(list.find((model) => model.ref === "mock/echo")?.isDefault, true);
    assert.equal(list.find((model) => model.ref === "mock/echo")?.available, true);

    const tools = await jsonRequest(`${server.url}/api/tools`, { token });
    assert.equal(tools.status, 200);
    const names = (tools.data.tools as Array<{ name: string }>).map((tool) => tool.name);
    for (const expected of ["read", "write", "edit", "glob", "grep", "webfetch", "bash"]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
  });

  it("reports model discovery support and refreshes live catalogs", async () => {
    const info = await jsonRequest(`${server.url}/api/info`, { token });
    assert.equal(info.status, 200);
    const features = info.data.features as Record<string, boolean>;
    assert.equal(features.modelDiscovery, true);
    assert.equal(typeof features.web, "boolean");

    const refreshed = await jsonRequest(
      `${server.url}/api/models?refresh=1&provider=mock&free=1`,
      { token },
    );
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.data.refreshed, true);
    assert.equal(refreshed.data.provider, "mock");
    assert.equal(refreshed.data.freeOnly, true);
    assert.deepEqual(refreshed.data.warnings, []);
    const models = refreshed.data.models as Array<{
      ref: string;
      source: string;
      free?: boolean;
      available: boolean;
      isDefault: boolean;
    }>;
    assert.deepEqual(
      models.map((model) => ({
        ref: model.ref,
        source: model.source,
        free: model.free,
        available: model.available,
        isDefault: model.isDefault,
      })),
      [{ ref: "mock/echo", source: "discovered", free: true, available: true, isDefault: true }],
    );

    const notRefreshed = await jsonRequest(`${server.url}/api/models`, { token });
    assert.equal(notRefreshed.status, 200);
    assert.equal("refreshed" in notRefreshed.data, false);
    assert.ok(
      (notRefreshed.data.models as Array<{ ref: string }>).some((model) => model.ref === "mock/echo"),
    );

    const unknown = await jsonRequest(`${server.url}/api/models?refresh=1&provider=missing`, {
      token,
    });
    assert.equal(unknown.status, 400);
    assert.match(String(unknown.data.error), /Unknown provider "missing"/);
  });

  it("creates, lists, loads, and deletes sessions", async () => {
    const created = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "API session", model: "mock/echo" }),
    });
    assert.equal(created.status, 201);
    const session = created.data.session as Session;
    assert.equal(session.title, "API session");
    assert.equal(session.cwd, projectDir);
    assert.equal(session.model, "mock/echo");
    assert.match(session.id, /^ses_/);

    const list = await jsonRequest(`${server.url}/api/sessions`, { token });
    assert.equal(list.status, 200);
    assert.ok((list.data.sessions as Array<{ id: string }>).some((item) => item.id === session.id));

    const loaded = await jsonRequest(`${server.url}/api/sessions/${session.id}`, { token });
    assert.equal(loaded.status, 200);
    assert.equal((loaded.data.session as Session).id, session.id);

    const deleted = await jsonRequest(`${server.url}/api/sessions/${session.id}`, {
      method: "DELETE",
      token,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.deleted, true);
    const gone = await jsonRequest(`${server.url}/api/sessions/${session.id}`, { token });
    assert.equal(gone.status, 404);
  });

  it("validates request bodies and fields", async () => {
    const badJson = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: "{oops",
    });
    assert.equal(badJson.status, 400);
    assert.match(String(badJson.data.error), /valid JSON/);

    const badArray = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: "[]",
    });
    assert.equal(badArray.status, 400);

    const badCwd = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: "does-not-exist" }),
    });
    assert.equal(badCwd.status, 400);
    assert.match(String(badCwd.data.error), /not a directory/);

    const badTitle = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: 5 }),
    });
    assert.equal(badTitle.status, 400);

    assert.equal((await jsonRequest(`${server.url}/api/unknown`, { token })).status, 404);
    assert.equal(
      (await jsonRequest(`${server.url}/api/sessions/ses_missing`, { method: "DELETE", token })).status,
      404,
    );
    assert.equal(
      (await jsonRequest(`${server.url}/api/sessions/ses_missing`, { method: "GET", token })).status,
      404,
    );
  });

  async function newSession(title: string): Promise<Session> {
    const response = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, model: "mock/echo" }),
    });
    assert.equal(response.status, 201);
    return response.data.session as Session;
  }

  it("runs prompts synchronously when stream=false", async () => {
    const session = await newSession("Sync prompt");
    const result = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello server", stream: false }),
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.finalText, "Mock response: hello server");
    assert.equal(result.data.stoppedReason, "completed");
    const updated = result.data.session as Session;
    assert.equal(updated.messages.length, 2);
    assert.equal(updated.messages[0]?.content, "hello server");
    // Existing explicit titles are preserved; untitled sessions derive their title from the prompt.
    assert.equal(updated.title, "Sync prompt");

    const reloaded = await jsonRequest(`${server.url}/api/sessions/${session.id}`, { token });
    assert.equal((reloaded.data.session as Session).messages.length, 2);

    const queryStream = await jsonRequest(
      `${server.url}/api/sessions/${session.id}/prompt?stream=false`,
      {
        method: "POST",
        token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "second" }),
      },
    );
    assert.equal(queryStream.status, 200);
    assert.equal(queryStream.data.finalText, "Mock response: second");
  });

  it("validates prompt requests", async () => {
    const session = await newSession("Prompt validation");
    const empty = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "   " }),
    });
    assert.equal(empty.status, 400);
    const missing = await jsonRequest(`${server.url}/api/sessions/ses_nope/prompt`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    assert.equal(missing.status, 404);
    const badModel = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi", model: "unknown-provider/x" }),
    });
    assert.equal(badModel.status, 400);
    assert.match(String(badModel.data.error), /Unknown provider/);
    const badAuto = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi", auto: "yes" }),
    });
    assert.equal(badAuto.status, 400);
  });

  it("streams agent events as server-sent events", async () => {
    const session = await newSession("Streaming prompt");
    const response = await fetch(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "stream this" }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const events: Array<{ event?: string; data: AgentEvent }> = [];
    for await (const sse of parseSSE(response)) {
      if (!sse.data) continue;
      events.push({ event: sse.event, data: JSON.parse(sse.data) as AgentEvent });
    }
    const types = events.map((item) => item.data.type);
    assert.deepEqual(types, [
      "user-message",
      "step-start",
      "text-delta",
      "assistant-message",
      "step-finish",
      "done",
    ]);
    assert.equal(events[0]?.event, "user-message");
    const textDelta = events.find((item) => item.data.type === "text-delta")?.data;
    assert.equal(textDelta?.type === "text-delta" ? textDelta.text : "", "Mock response: stream this");
    const done = events[events.length - 1]?.data;
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.finalText, "Mock response: stream this");
      assert.equal(done.stoppedReason, "completed");
      assert.equal(done.session.messages.length, 2);
    }
  });

  it("serves the built web app and blocks path traversal", async () => {
    const built = await fs
      .stat(distWebIndex)
      .then((stat) => stat.isFile())
      .catch(() => false);
    const index = await fetch(`${server.url}/`);
    if (!built) {
      assert.equal(index.status, 503);
      assert.match(await index.text(), /not built/);
      return;
    }
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    const html = await index.text();
    assert.match(html, /FreeCode/);
    assert.match(html, /manifest\.webmanifest/);
    assert.match(html, /apple-mobile-web-app-capable/);

    const script = await fetch(`${server.url}/app.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /text\/javascript/);
    const manifest = await fetch(`${server.url}/manifest.webmanifest`);
    assert.match(manifest.headers.get("content-type") ?? "", /application\/manifest\+json/);
    const icon = await fetch(`${server.url}/icon.svg`);
    assert.match(icon.headers.get("content-type") ?? "", /image\/svg\+xml/);

    const spaRoute = await fetch(`${server.url}/some/client/route`);
    assert.equal(spaRoute.status, 200);
    assert.match(await spaRoute.text(), /FreeCode/);

    const missingAsset = await fetch(`${server.url}/missing.js`);
    assert.equal(missingAsset.status, 404);

    const traversal = await fetch(`${server.url}/..%2f..%2fpackage.json`);
    assert.equal(traversal.status, 403);

    const head = await fetch(`${server.url}/`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  });
});

describe("FreeCode server with a custom OpenAI-compatible provider", () => {
  let tempDir: string;
  let workspace: string;
  let vectorServer: TestHttpServer;
  let server: RunningServer;
  let requestLog: Array<Record<string, unknown>> = [];
  // Optional hook that lets a test pause the fake provider mid-request.
  let beforeRespond: (() => Promise<void>) | undefined;
  let onRequest: (() => void) | undefined;

  before(async () => {
    tempDir = await makeTempDir("freecode-server-e2e-");
    workspace = path.join(tempDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    vectorServer = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      requestLog.push(body);
      const hook = beforeRespond;
      beforeRespond = undefined;
      const listener = onRequest;
      onRequest = undefined;
      listener?.();
      if (hook) await hook();
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
      const hasToolResult = messages.some((message) => message.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!hasToolResult) {
        res.write(sseChunk({ choices: [{ delta: { content: "Writing the file." } }] }));
        res.write(
          sseChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_write",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({ path: "created.txt", content: "from the fake model\n" }),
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
        res.write(sseChunk({ choices: [{ delta: { content: "All done, file created." } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    server = await startServer({
      cwd: workspace,
      port: 0,
      config: {
        provider: {
          fake: { type: "openai", baseURL: vectorServer.url, apiKey: "fake-key", models: ["model-1"] },
        },
        model: "fake/model-1",
        permission: { edit: "ask" },
      },
      env: { FREECODE_DATA_DIR: path.join(tempDir, "data") },
    });
  });

  after(async () => {
    await server.close();
    await vectorServer.close();
    await removeTempDir(tempDir);
  });

  it("runs tools end-to-end over SSE with auto-approval and persists files", async () => {
    requestLog = [];
    const created = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake/model-1" }),
    });
    const session = created.data.session as Session;
    const response = await fetch(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "create the file", auto: true }),
    });
    assert.equal(response.status, 200);
    const events: AgentEvent[] = [];
    for await (const sse of parseSSE(response)) {
      if (sse.data) events.push(JSON.parse(sse.data) as AgentEvent);
    }
    const toolCall = events.find((event) => event.type === "tool-call");
    assert.equal(toolCall?.type, "tool-call");
    if (toolCall?.type === "tool-call") {
      assert.equal(toolCall.call.name, "write");
      assert.equal(toolCall.summary, "created.txt");
    }
    const toolResult = events.find((event) => event.type === "tool-result");
    assert.equal(toolResult?.type, "tool-result");
    if (toolResult?.type === "tool-result") {
      assert.equal(toolResult.result.isError, undefined);
      assert.match(toolResult.result.output, /Wrote 20 bytes to created\.txt/);
    }
    const done = events[events.length - 1];
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.finalText, "All done, file created.");
      assert.equal(done.stoppedReason, "completed");
    }
    assert.equal(await fs.readFile(path.join(workspace, "created.txt"), "utf8"), "from the fake model\n");
    assert.equal(requestLog.length, 2);
    const secondMessages = requestLog[1]?.messages as Array<{ role: string; content?: string }>;
    assert.equal(
      secondMessages.some((message) => message.role === "tool" && /Wrote 20 bytes/.test(message.content ?? "")),
      true,
    );
    // The second request must be a snapshot of the history at call time (no trailing assistant message yet).
    assert.deepEqual(
      secondMessages.map((message) => message.role),
      ["system", "user", "assistant", "tool"],
    );
  });

  it("denies ask-level tools without auto and reports the denial in the stream", async () => {
    await fs.rm(path.join(workspace, "created.txt"), { force: true });
    const created = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake/model-1" }),
    });
    const session = created.data.session as Session;
    const response = await fetch(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "create the file", auto: false }),
    });
    assert.equal(response.status, 200);
    const events: AgentEvent[] = [];
    for await (const sse of parseSSE(response)) {
      if (sse.data) events.push(JSON.parse(sse.data) as AgentEvent);
    }
    const denied = events.find((event) => event.type === "permission-denied");
    assert.equal(denied?.type, "permission-denied");
    if (denied?.type === "permission-denied") {
      assert.match(denied.reason, /no interactive approver/);
    }
    const toolResult = events.find((event) => event.type === "tool-result");
    assert.equal(toolResult?.type, "tool-result");
    if (toolResult?.type === "tool-result") {
      assert.equal(toolResult.result.isError, true);
      assert.match(toolResult.result.output, /Permission denied/);
    }
    const exists = await fs
      .stat(path.join(workspace, "created.txt"))
      .then(() => true)
      .catch(() => false);
    assert.equal(exists, false);
  });

  it("rejects concurrent prompts for the same session with 409", async () => {
    const created = await jsonRequest(`${server.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake/model-1" }),
    });
    const session = created.data.session as Session;

    // Hold the fake provider's first response until the second request has been attempted.
    let releaseProvider = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      onRequest = resolve;
    });
    beforeRespond = () => gate;

    const firstPromise = fetch(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "first", stream: false, auto: true }),
    });
    await firstStarted;
    // Second request arrives while the first is still waiting on the provider.
    const second = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "second", stream: false }),
    });
    assert.equal(second.status, 409);
    assert.match(String(second.data.error), /already running/);

    releaseProvider();
    const first = await firstPromise;
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { finalText?: string };
    assert.equal(firstBody.finalText, "All done, file created.");

    // The session must be usable again once the first prompt finished.
    const third = await jsonRequest(`${server.url}/api/sessions/${session.id}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "third", stream: false, auto: true }),
    });
    assert.equal(third.status, 200);
  });
});
