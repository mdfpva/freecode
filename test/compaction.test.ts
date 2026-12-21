import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, ChatMessage, Provider, Session } from "../src/core/types.ts";
import { runAgent } from "../src/core/agent.ts";
import {
  COMPACTION_PREFIX,
  compactSession,
  effectiveKeepTokens,
  estimateContextTokens,
  estimateConversationTokens,
  estimateMessageTokens,
  estimateTokens,
  generateCompactionSummary,
  isCompactionSummary,
  planCompaction,
} from "../src/core/compaction.ts";
import { createSession, deriveTitle } from "../src/core/session.ts";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { createNodeRuntime } from "../src/node/runtime.ts";
import { loadConfig } from "../src/node/config.ts";
import { FileSessionStore } from "../src/node/session-store.ts";
import { startServer } from "../src/node/server.ts";
import { compactLocalSession } from "../src/web/local-agent.ts";
import { DEFAULT_SETTINGS } from "../src/web/settings.ts";
import { compactRemoteSession } from "../src/web/remote.ts";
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

function user(content: string): ChatMessage {
  return { role: "user", content };
}

function assistant(content: string): ChatMessage {
  return { role: "assistant", content };
}

describe("compaction planning and summaries", () => {
  it("estimates tokens and plans whole-turn compaction", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    assert.equal(
      estimateMessageTokens({
        role: "assistant",
        content: "hello",
        toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"/a"}' }],
      }) > estimateMessageTokens({ role: "assistant", content: "hello" }),
      true,
    );
    assert.equal(estimateConversationTokens([]), 0);
    assert.ok(estimateContextTokens("system", [user("hello")]) > 0);

    const oldTurn = [user("old question ".repeat(40)), assistant("old answer ".repeat(40))];
    const middleTurn = [user("middle question"), assistant("middle answer")];
    const latestTurn = [user("latest question"), assistant("latest answer")];
    const messages = [...oldTurn, ...middleTurn, ...latestTurn];

    // Everything fits within the keep budget: automatic compaction has nothing to do.
    assert.equal(planCompaction(messages, 10_000), null);
    // Manual compaction (force) still summarizes the oldest turn while keeping recent turns.
    const forced = planCompaction(messages, 10_000, true);
    assert.ok(forced);
    assert.deepEqual(forced.prefix, oldTurn);
    assert.deepEqual(forced.keep, [...middleTurn, ...latestTurn]);
    // Force also works with just two user turns and after a previous summary.
    assert.deepEqual(planCompaction([user("one"), assistant("r1"), user("two")], 10_000, true), {
      prefix: [user("one"), assistant("r1")],
      keep: [user("two")],
    });
    // Cannot compact a conversation with only one user turn.
    assert.equal(planCompaction([user("one"), assistant("reply")], 1), null);
    assert.equal(planCompaction([user("one"), assistant("reply")], 1, true), null);
    // Keep only the latest whole turn when the budget is tiny.
    const tiny = planCompaction(messages, 1);
    assert.ok(tiny);
    assert.deepEqual(tiny.prefix, [...oldTurn, ...middleTurn]);
    assert.deepEqual(tiny.keep, latestTurn);
    // Keep the middle + latest turns when they fit, but not the large old turn.
    const partial = planCompaction(messages, 40);
    assert.ok(partial);
    assert.deepEqual(partial.prefix, oldTurn);
    assert.deepEqual(partial.keep, [...middleTurn, ...latestTurn]);

    // Tool calls and results stay together inside a kept turn.
    const toolTurn: ChatMessage[] = [
      user("run the tool"),
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"/x"}' }],
      },
      { role: "tool", toolName: "read", toolCallId: "c1", content: "contents" },
      assistant("done"),
    ];
    const plan = planCompaction([user("first"), assistant("first reply"), ...toolTurn], 1);
    assert.ok(plan);
    assert.deepEqual(plan.keep, toolTurn);

    // A previous summary is folded into the next summary, never kept as a lone prefix.
    const previousSummary: ChatMessage = { role: "user", content: `${COMPACTION_PREFIX}earlier` };
    assert.equal(isCompactionSummary(previousSummary), true);
    assert.equal(planCompaction([previousSummary, user("u2"), assistant("a2")], 1), null);
    assert.equal(
      planCompaction([previousSummary, user("u2"), assistant("a2"), user("u3")], 10_000),
      null,
    );
    // Manual compaction folds a previous summary together with newer real turns.
    assert.deepEqual(
      planCompaction([previousSummary, user("u2"), assistant("a2"), user("u3")], 10_000, true),
      {
        prefix: [previousSummary, user("u2"), assistant("a2")],
        keep: [user("u3")],
      },
    );
    const recompact = planCompaction(
      [previousSummary, user("u2"), assistant("a2"), user("u3"), assistant("a3")],
      1,
    );
    assert.ok(recompact);
    assert.deepEqual(recompact.prefix, [previousSummary, user("u2"), assistant("a2")]);
    assert.deepEqual(recompact.keep, [user("u3"), assistant("a3")]);

    assert.equal(effectiveKeepTokens(50_000, 4_000), 4_000);
    assert.equal(effectiveKeepTokens(100, 4_000), 50);
    assert.equal(effectiveKeepTokens(100, 1), 1);
  });

  it("generates summaries with no tools and handles errors, aborts, and timeouts", async () => {
    const provider = new ScriptedProvider([{ text: "  ## Summary\nFixed the bug.\n" }]);
    const summary = await generateCompactionSummary({
      provider,
      model: "tiny",
      messages: [
        user("Please fix src/app.ts"),
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "c1", name: "edit", arguments: '{"path":"src/app.ts"}' }],
        },
        { role: "tool", toolName: "edit", toolCallId: "c1", content: "ok" },
        assistant("Fixed it."),
      ],
    });
    assert.equal(summary, "## Summary\nFixed the bug.");
    const request = provider.requests[0]!;
    assert.equal(request.model, "tiny");
    assert.deepEqual(request.tools, []);
    assert.equal(request.maxTokens, 1200);
    assert.match(request.system, /summary/i);
    assert.equal(request.messages.length, 1);
    const content = request.messages[0]!.content;
    assert.match(content, /Please fix src\/app\.ts/);
    assert.match(content, /edit\(/);
    assert.match(content, /Tool result \(edit\)/);
    assert.match(content, /Fixed it\./);

    const emptyProvider = new ScriptedProvider([{ text: "   " }]);
    assert.equal(
      await generateCompactionSummary({ provider: emptyProvider, model: "tiny", messages: [user("x")] }),
      null,
    );
    const failing = new ScriptedProvider([{ error: new Error("down") }]);
    assert.equal(
      await generateCompactionSummary({ provider: failing, model: "tiny", messages: [user("x")] }),
      null,
    );
    assert.equal(
      await generateCompactionSummary({ provider: new ScriptedProvider([]), model: "tiny", messages: [user("x")], signal: AbortSignal.abort() }),
      null,
    );

    const hanging: Provider = {
      id: "hang",
      async *stream(request) {
        await new Promise<void>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
        yield { type: "done" };
      },
    };
    const started = Date.now();
    assert.equal(
      await generateCompactionSummary({
        provider: hanging,
        model: "tiny",
        messages: [user("x")],
        timeoutMs: 40,
      }),
      null,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it("compacts a session in place and leaves it untouched on failure", async () => {
    const session = createSession({ cwd: "/", title: "Work" });
    session.messages.push(
      user("old question"),
      assistant("old answer"),
      user("current task"),
    );
    const originalUpdatedAt = "2020-01-01T00:00:00.000Z";
    session.updatedAt = originalUpdatedAt;

    const provider = new ScriptedProvider([{ text: "Summary of old work" }]);
    const result = await compactSession(session, {
      provider,
      model: "tiny",
      keepTokens: 1,
    });
    assert.equal(result.compacted, true);
    assert.equal(result.removedMessages, 2);
    assert.equal(result.keptMessages, 1);
    assert.equal(result.summary, "Summary of old work");
    assert.equal(session.messages.length, 2);
    assert.equal(session.messages[0]!.role, "user");
    assert.equal(session.messages[0]!.content, `${COMPACTION_PREFIX}Summary of old work`);
    assert.equal(session.messages[1]!.content, "current task");
    assert.notEqual(session.updatedAt, originalUpdatedAt);

    // Second compaction has only one real user turn left: no provider call.
    const noCall = new ScriptedProvider([]);
    const second = await compactSession(session, { provider: noCall, model: "tiny", keepTokens: 1 });
    assert.equal(second.compacted, false);
    assert.equal(noCall.requests.length, 0);
    assert.equal(session.messages.length, 2);

    // Manual compaction on a short session summarizes the oldest turn even though it fits.
    const shortSession = createSession({ cwd: "/" });
    shortSession.messages.push(user("short old"), assistant("short reply"), user("short latest"));
    const noForce = new ScriptedProvider([]);
    const skipped = await compactSession(shortSession, {
      provider: noForce,
      model: "tiny",
      keepTokens: 10_000,
    });
    assert.equal(skipped.compacted, false);
    assert.equal(noForce.requests.length, 0);
    const forcedProvider = new ScriptedProvider([{ text: "Short summary" }]);
    const forced = await compactSession(shortSession, {
      provider: forcedProvider,
      model: "tiny",
      keepTokens: 10_000,
      force: true,
    });
    assert.equal(forced.compacted, true);
    assert.equal(forced.removedMessages, 2);
    assert.equal(forced.keptMessages, 1);
    assert.equal(shortSession.messages[0]?.content, `${COMPACTION_PREFIX}Short summary`);
    assert.equal(shortSession.messages[1]?.content, "short latest");

    const failingSession = createSession({ cwd: "/" });
    failingSession.messages.push(user("old"), assistant("reply"), user("current"));
    const before = structuredClone(failingSession.messages);
    const failing = new ScriptedProvider([{ error: new Error("summary failed") }]);
    const failed = await compactSession(failingSession, {
      provider: failing,
      model: "tiny",
      keepTokens: 1,
    });
    assert.equal(failed.compacted, false);
    assert.equal(failingSession.messages.length, before.length);
    assert.deepEqual(failingSession.messages, before);
  });
});

describe("agent auto-compaction", () => {
  it("compacts older turns before the request and emits a compaction event", async () => {
    const workspace = new MemoryWorkspaceFs();
    const tools = createCoreToolRegistry(workspace, { webFetch: false });
    const session = createSession({ cwd: "/", title: "Existing title" });
    session.messages.push(
      user("first old request"),
      assistant("first old reply"),
      user("second old request"),
      assistant("second old reply"),
    );
    session.updatedAt = "2020-01-01T00:00:00.000Z";

    const mainProvider = new ScriptedProvider([{ text: "final answer" }]);
    const summaryProvider = new ScriptedProvider([{ text: "Older work summary" }]);
    const events: AgentEvent[] = [];
    const saves: Session[] = [];
    const result = await runAgent(
      {
        provider: mainProvider,
        model: "main/model",
        systemPrompt: "test",
        tools,
        session,
        titleModel: { provider: new ScriptedProvider([{ text: "Should not run" }]), model: "tiny" },
        compaction: {
          model: { provider: summaryProvider, model: "tiny" },
          threshold: 100,
          keepTokens: 1,
        },
        onEvent: (event) => {
          events.push(event);
        },
        saveSession: async (updated) => {
          saves.push(structuredClone(updated));
        },
      },
      "current request",
    );
    assert.equal(result.finalText, "final answer");
    assert.deepEqual(
      events.map((event) => event.type),
      [
        "user-message",
        "compaction",
        "step-start",
        "text-delta",
        "assistant-message",
        "step-finish",
        "done",
      ],
    );
    const compactionEvent = events[1];
    assert.equal(compactionEvent?.type, "compaction");
    if (compactionEvent?.type === "compaction") {
      assert.equal(compactionEvent.removedMessages, 4);
      assert.equal(compactionEvent.keptMessages, 1);
      assert.equal(compactionEvent.summary, "Older work summary");
    }
    assert.equal(summaryProvider.requests.length, 1);
    assert.equal(summaryProvider.requests[0]?.model, "tiny");
    assert.equal(summaryProvider.requests[0]?.tools.length, 0);
    assert.match(summaryProvider.requests[0]?.messages[0]?.content ?? "", /first old request/);

    assert.equal(mainProvider.requests.length, 1);
    const sent = mainProvider.requests[0]!.messages;
    assert.equal(sent.length, 2);
    assert.equal(sent[0]!.content, `${COMPACTION_PREFIX}Older work summary`);
    assert.equal(sent[1]!.content, "current request");
    assert.equal(session.messages.length, 3);
    assert.equal(session.messages[0]!.content, `${COMPACTION_PREFIX}Older work summary`);
    assert.equal(session.messages[1]!.content, "current request");
    assert.equal(session.messages[2]!.content, "final answer");
    assert.equal(saves.some((saved) => saved.messages[0]?.content.startsWith(COMPACTION_PREFIX)), true);
    assert.equal(session.title, "Existing title");
  });

  it("keeps the full history when the summary fails and honors threshold 0", async () => {
    const workspace = new MemoryWorkspaceFs();
    const tools = createCoreToolRegistry(workspace, { webFetch: false });
    const makeOldSession = (): Session => {
      const session = createSession({ cwd: "/" });
      session.messages.push(user("old one"), assistant("old reply"), user("old two"), assistant("old reply two"));
      return session;
    };

    const session = makeOldSession();
    const mainProvider = new ScriptedProvider([{ text: "still works" }]);
    const failingSummary = new ScriptedProvider([{ error: new Error("summary down") }]);
    const events: AgentEvent[] = [];
    const result = await runAgent(
      {
        provider: mainProvider,
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session,
        compaction: {
          model: { provider: failingSummary, model: "tiny" },
          threshold: 100,
          keepTokens: 1,
        },
        onEvent: (event) => {
          events.push(event);
        },
      },
      "new prompt",
    );
    assert.equal(result.finalText, "still works");
    assert.equal(events.some((event) => event.type === "compaction"), false);
    assert.equal(failingSummary.requests.length, 1);
    assert.equal(mainProvider.requests[0]!.messages.length, 5);
    assert.equal(session.messages.length, 6);
    assert.equal(session.title, deriveTitle("new prompt"));

    const disabledSession = makeOldSession();
    const disabledMain = new ScriptedProvider([{ text: "no compaction" }]);
    const unusedSummary = new ScriptedProvider([]);
    await runAgent(
      {
        provider: disabledMain,
        model: "mock/echo",
        systemPrompt: "test",
        tools,
        session: disabledSession,
        compaction: {
          model: { provider: unusedSummary, model: "tiny" },
          threshold: 0,
          keepTokens: 1,
        },
      },
      "another prompt",
    );
    assert.equal(unusedSummary.requests.length, 0);
    assert.equal(disabledSession.messages.some((message) => isCompactionSummary(message)), false);
  });
});

describe("compaction runtime and config", () => {
  it("builds runtime compaction options and validates config fields", async () => {
    const dir = await makeTempDir();
    try {
      const env = baseEnv({
        FREECODE_CONFIG_DIR: path.join(dir, "config"),
        FREECODE_DATA_DIR: path.join(dir, "data"),
      });
      const runtime = await createNodeRuntime({
        cwd: dir,
        config: {
          model: "mock/echo",
          smallModel: "mock/echo",
          agent: { compactThreshold: 1234, compactKeepTokens: 567 },
        },
        env,
      });
      try {
        assert.equal(runtime.compaction.threshold, 1234);
        assert.equal(runtime.compaction.keepTokens, 567);
        assert.equal(runtime.compaction.model?.model, "echo");
        assert.equal(runtime.compaction.model?.provider.id, "mock");
        assert.deepEqual(runtime.warnings, []);
      } finally {
        await runtime.close();
      }

      const plain = await createNodeRuntime({
        cwd: dir,
        config: { model: "mock/echo" },
        env,
      });
      try {
        assert.deepEqual(plain.compaction, {});
      } finally {
        await plain.close();
      }

      const badConfigs: Array<[Record<string, unknown>, RegExp]> = [
        [{ agent: [] }, /"agent" must be an object/],
        [{ agent: { compactThreshold: -1 } }, /agent\.compactThreshold must be a non-negative integer/],
        [{ agent: { compactThreshold: "50" } }, /agent\.compactThreshold must be a non-negative integer/],
        [{ agent: { compactKeepTokens: 0 } }, /agent\.compactKeepTokens must be a positive integer/],
        [{ agent: { compactKeepTokens: 1.5 } }, /agent\.compactKeepTokens must be a positive integer/],
        [{ agent: { maxSteps: 0 } }, /agent\.maxSteps must be a positive integer/],
        [{ agent: { systemPrompt: 5 } }, /agent\.systemPrompt must be a string/],
      ];
      for (const [index, [config, pattern]] of badConfigs.entries()) {
        const file = path.join(dir, `bad-config-${index}.json`);
        await fs.writeFile(file, JSON.stringify(config), "utf8");
        await assert.rejects(() => loadConfig({ cwd: dir, configPath: file }), pattern);
      }
      const goodFile = path.join(dir, "good-config.json");
      await fs.writeFile(
        goodFile,
        JSON.stringify({ agent: { compactThreshold: 0, compactKeepTokens: 500 } }),
        "utf8",
      );
      const loaded = await loadConfig({ cwd: dir, configPath: goodFile });
      assert.equal(loaded.config.agent?.compactThreshold, 0);
      assert.equal(loaded.config.agent?.compactKeepTokens, 500);
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("compaction integrations", () => {
  it("auto-compacts through the CLI and persists the summary", async () => {
    const dir = await makeTempDir();
    try {
      const project = path.join(dir, "project");
      await fs.mkdir(project, { recursive: true });
      const dataDir = path.join(dir, "data-dir");
      const calls: Array<{ model: string; tools?: unknown[]; system: string; messages: unknown[] }> = [];
      const provider = await startTestHttpServer(async (req, res) => {
        const body = JSON.parse(await readRequestBody(req)) as {
          model?: string;
          messages?: Array<{ role?: string; content?: string }>;
          tools?: unknown[];
        };
        const model = body.model ?? "";
        const system = body.messages?.find((message) => message.role === "system")?.content ?? "";
        calls.push({ model, tools: body.tools, system, messages: body.messages ?? [] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const text = model === "tiny" ? "Old parser work summary" : "Main response.";
        res.write(sseChunk({ choices: [{ delta: { content: text } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        res.write("data: [DONE]\n\n");
        res.end();
      });
      try {
        const store = new FileSessionStore(path.join(dataDir, "sessions"));
        const session = await store.create({
          cwd: project,
          model: "fake/main",
          title: "Existing title",
        });
        session.messages.push(
          { role: "user", content: "old context ".repeat(2500) },
          { role: "assistant", content: "old reply ".repeat(2500) },
        );
        await store.save(session);

        const configPath = path.join(dir, "config.json");
        await fs.writeFile(
          configPath,
          JSON.stringify({
            model: "fake/main",
            smallModel: "fake/tiny",
            agent: { compactThreshold: 10_000, compactKeepTokens: 1 },
            provider: {
              fake: {
                type: "openai",
                baseURL: provider.url,
                apiKey: "fake-key",
                models: ["main", "tiny"],
              },
            },
          }),
          "utf8",
        );
        const env = baseEnv({
          HOME: path.join(dir, "home"),
          FREECODE_CONFIG_DIR: path.join(dir, "config-dir"),
          FREECODE_DATA_DIR: dataDir,
        });
        const result = await runCli(
          ["run", "--config", configPath, "--session", session.id, "--json", "follow up"],
          { cwd: project, env },
        );
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stderr.trim(), "");
        const events = parseJsonLines(result.stdout);
        const types = events.map((event) => event.type);
        assert.ok(types.indexOf("compaction") > types.indexOf("user-message"));
        assert.ok(types.indexOf("compaction") < types.indexOf("step-start"));
        const done = events[events.length - 1];
        assert.equal(done?.type, "done");
        if (done?.type === "done") {
          assert.equal(done.finalText, "Main response.");
          assert.equal(done.session.messages[0]?.content, `${COMPACTION_PREFIX}Old parser work summary`);
          assert.equal(done.session.messages[1]?.content, "follow up");
        }
        assert.deepEqual(calls.map((call) => call.model), ["tiny", "main"]);
        assert.equal(calls[0]?.tools?.length ?? 0, 0);
        assert.match(calls[0]?.system ?? "", /summary/i);
        assert.match(JSON.stringify(calls[0]?.messages ?? []), /old context/);

        const stored = JSON.parse(
          await fs.readFile(path.join(dataDir, "sessions", `${session.id}.json`), "utf8"),
        ) as Session;
        assert.equal(stored.messages[0]?.content, `${COMPACTION_PREFIX}Old parser work summary`);
        assert.equal(stored.title, "Existing title");
      } finally {
        await provider.close();
      }
    } finally {
      await removeTempDir(dir);
    }
  });

  it("compacts a stored session from the CLI sessions command", async () => {
    const dir = await makeTempDir();
    try {
      const dataDir = path.join(dir, "data-dir");
      const modelsSeen: string[] = [];
      const provider = await startTestHttpServer(async (req, res) => {
        const body = JSON.parse(await readRequestBody(req)) as { model?: string };
        modelsSeen.push(body.model ?? "");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sseChunk({ choices: [{ delta: { content: "Compacted web work" } }] }));
        res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        res.write("data: [DONE]\n\n");
        res.end();
      });
      try {
        const configPath = path.join(dir, "config.json");
        await fs.writeFile(
          configPath,
          JSON.stringify({
            model: "fake/main",
            smallModel: "fake/tiny",
            agent: { compactKeepTokens: 1 },
            provider: {
              fake: { type: "openai", baseURL: provider.url, apiKey: "key", models: ["main", "tiny"] },
            },
          }),
          "utf8",
        );
        const store = new FileSessionStore(path.join(dataDir, "sessions"));
        const session = await store.create({ cwd: dir, model: "fake/main", title: "Web work" });
        session.messages.push(
          user("one"),
          assistant("reply one"),
          user("two"),
          assistant("reply two"),
          user("three"),
        );
        await store.save(session);
        const env = baseEnv({
          HOME: path.join(dir, "home"),
          FREECODE_CONFIG_DIR: path.join(dir, "config-dir"),
          FREECODE_DATA_DIR: dataDir,
        });

        const compacted = await runCli(
          ["sessions", "compact", session.id, "--config", configPath],
          { cwd: dir, env },
        );
        assert.equal(compacted.code, 0, compacted.stderr);
        assert.match(compacted.stdout, /Compacted session/);
        assert.match(compacted.stdout, /summarized 4 messages, kept 1/);
        assert.deepEqual(modelsSeen, ["tiny"]);
        const stored = await store.load(session.id);
        assert.equal(stored?.messages.length, 2);
        assert.equal(stored?.messages[0]?.content, `${COMPACTION_PREFIX}Compacted web work`);
        assert.equal(stored?.messages[1]?.content, "three");

        const again = await runCli(
          ["sessions", "compact", session.id, "--config", configPath, "--json"],
          { cwd: dir, env },
        );
        assert.equal(again.code, 0, again.stderr);
        const parsed = JSON.parse(again.stdout) as {
          compacted: boolean;
          removedMessages: number;
          keptMessages: number;
          session: Session;
        };
        assert.equal(parsed.compacted, false);
        assert.equal(parsed.removedMessages, 0);
        assert.equal(parsed.keptMessages, 2);
        assert.equal(parsed.session.messages.length, 2);
        assert.deepEqual(modelsSeen, ["tiny"]);

        const usage = await runCli(["sessions", "compact"], { cwd: dir, env });
        assert.notEqual(usage.code, 0);
        assert.match(usage.stderr, /Usage: freecode sessions compact <id>/);
      } finally {
        await provider.close();
      }
    } finally {
      await removeTempDir(dir);
    }
  });

  it("compacts through the HTTP server API and remote client", async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, "data");
    const store = new FileSessionStore(path.join(dataDir, "sessions"));
    const session = await store.create({ cwd: dir, model: "mock/echo", title: "Server work" });
    session.messages.push(user("old"), assistant("reply"), user("current"));
    await store.save(session);
    const server = await startServer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      dataDir,
      config: {
        model: "mock/echo",
        smallModel: "mock/echo",
      },
      env: baseEnv({ FREECODE_CONFIG_DIR: path.join(dir, "config"), FREECODE_DATA_DIR: dataDir }),
    });
    try {
      const info = (await fetch(`${server.url}/api/info`).then((res) => res.json())) as {
        features: { compaction: boolean };
      };
      assert.equal(info.features.compaction, true);

      const first = await compactRemoteSession(server.url, "", session.id);
      assert.equal(first.compacted, true);
      assert.equal(first.removedMessages, 2);
      assert.equal(first.keptMessages, 1);
      assert.equal(first.session.messages.length, 2);
      assert.ok(first.session.messages[0]?.content.startsWith(COMPACTION_PREFIX));
      assert.equal(first.session.messages[1]?.content, "current");

      const reloaded = (await fetch(`${server.url}/api/sessions/${session.id}`).then((res) =>
        res.json(),
      )) as { session: Session };
      assert.equal(reloaded.session.messages[0]?.content, first.session.messages[0]?.content);

      const second = await compactRemoteSession(server.url, "", session.id);
      assert.equal(second.compacted, false);
      assert.equal(second.removedMessages, 0);
      assert.equal(second.keptMessages, 2);

      const missing = await fetch(`${server.url}/api/sessions/ses_missing/compact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(missing.status, 404);
    } finally {
      await server.close();
      await removeTempDir(dir);
    }
  });

  it("auto-compacts server prompts with the small model", async () => {
    const dir = await makeTempDir();
    const calls: Array<{ model: string; tools?: unknown[]; system: string }> = [];
    const provider = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as {
        model?: string;
        messages?: Array<{ role?: string; content?: string }>;
        tools?: unknown[];
      };
      const model = body.model ?? "";
      const system = body.messages?.find((message) => message.role === "system")?.content ?? "";
      calls.push({ model, tools: body.tools, system });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        sseChunk({
          choices: [{ delta: { content: model === "tiny" ? "Server summary" : "Server answer" } }],
        }),
      );
      res.write(sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const dataDir = path.join(dir, "data");
    try {
      const store = new FileSessionStore(path.join(dataDir, "sessions"));
      const session = await store.create({ cwd: dir, model: "fake/main", title: "Explicit title" });
      session.messages.push(
        user("server old context ".repeat(1200)),
        assistant("server old reply ".repeat(1200)),
      );
      await store.save(session);
      const server = await startServer({
        cwd: dir,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        config: {
          model: "fake/main",
          smallModel: "fake/tiny",
          agent: { compactThreshold: 10_000, compactKeepTokens: 1 },
          provider: {
            fake: { type: "openai", baseURL: provider.url, apiKey: "key", models: ["main", "tiny"] },
          },
        },
        env: baseEnv({ FREECODE_CONFIG_DIR: path.join(dir, "config"), FREECODE_DATA_DIR: dataDir }),
      });
      try {
        const response = await fetch(`${server.url}/api/sessions/${session.id}/prompt`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "hello server", stream: false }),
        });
        const body = (await response.json()) as { session: Session; finalText: string };
        assert.equal(response.status, 200);
        assert.equal(body.finalText, "Server answer");
        assert.equal(body.session.messages[0]?.content, `${COMPACTION_PREFIX}Server summary`);
        assert.equal(body.session.messages[1]?.content, "hello server");
        assert.deepEqual(calls.map((call) => call.model), ["tiny", "main"]);
        assert.equal(calls[0]?.tools?.length ?? 0, 0);
        assert.match(calls[0]?.system ?? "", /summary/i);
      } finally {
        await server.close();
      }
    } finally {
      await provider.close();
      await removeTempDir(dir);
    }
  });

  it("compacts sessions in browser local mode", async () => {
    const session = createSession({ cwd: "/", model: "mock/echo" });
    session.messages.push(
      user("old local context ".repeat(1200)),
      assistant("old local reply ".repeat(1200)),
      user("new local task"),
    );
    const result = await compactLocalSession({
      settings: { ...DEFAULT_SETTINGS },
      session,
    });
    assert.equal(result.compacted, true);
    assert.equal(result.removedMessages, 2);
    assert.equal(result.keptMessages, 1);
    assert.equal(session.messages.length, 2);
    assert.ok(session.messages[0]?.content.startsWith(`${COMPACTION_PREFIX}Mock response:`));
    assert.equal(session.messages[1]?.content, "new local task");

    // Manual compaction with the default keep budget still summarizes a short conversation.
    const short = createSession({ cwd: "/" });
    short.messages.push(user("one"), assistant("reply"), user("two"));
    const forced = await compactLocalSession({ settings: { ...DEFAULT_SETTINGS }, session: short });
    assert.equal(forced.compacted, true);
    assert.equal(forced.removedMessages, 2);
    assert.equal(forced.keptMessages, 1);
    assert.equal(short.messages.length, 2);
    assert.ok(short.messages[0]?.content.startsWith(COMPACTION_PREFIX));
    assert.equal(short.messages[1]?.content, "two");

    // A single user turn has nothing older to summarize.
    const single = createSession({ cwd: "/" });
    single.messages.push(user("only"), assistant("reply"));
    const unchanged = structuredClone(single.messages);
    const none = await compactLocalSession({ settings: { ...DEFAULT_SETTINGS }, session: single });
    assert.equal(none.compacted, false);
    assert.deepEqual(single.messages, unchanged);
  });
});
