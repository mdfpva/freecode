import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Session, SessionSummary } from "../src/core/types.ts";
import { createSession, sessionMatchesQuery } from "../src/core/session.ts";
import { FileSessionStore } from "../src/node/session-store.ts";
import { startServer } from "../src/node/server.ts";
import { BrowserSessionStore } from "../src/web/browser-store.ts";
import { listRemoteSessions } from "../src/web/remote.ts";
import { safeStorage } from "../src/web/storage.ts";
import { makeTempDir, removeTempDir } from "./helpers.ts";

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

describe("session search", () => {
  it("matches queries against session metadata, messages, and tool calls", () => {
    const session = createSession({ cwd: "/work/proj", model: "mock/echo", title: "Refactor parser" });
    session.messages.push({ role: "user", content: "Please fix Bug #42" });
    session.messages.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "edit", arguments: '{"path":"src/parser.ts"}' }],
    });
    session.messages.push({ role: "tool", toolName: "edit", toolCallId: "c1", content: "ok" });

    assert.equal(sessionMatchesQuery(session, ""), true);
    assert.equal(sessionMatchesQuery(session, "   "), true);
    assert.equal(sessionMatchesQuery(session, "PARSER"), true);
    assert.equal(sessionMatchesQuery(session, "bug 42 parser.ts"), true);
    assert.equal(sessionMatchesQuery(session, "edit ok"), true);
    assert.equal(sessionMatchesQuery(session, "mock/echo"), true);
    assert.equal(sessionMatchesQuery(session, session.id), true);
    assert.equal(sessionMatchesQuery(session, "fix login"), false);
  });

  it("searches sessions in FileSessionStore and BrowserSessionStore", async () => {
    const dir = await makeTempDir();
    const keysBefore = safeStorage.keys("freecode.session.");
    try {
      const fileStore = new FileSessionStore(path.join(dir, "sessions"));
      const parser = await fileStore.create({ cwd: dir, title: "Parser bug", model: "mock/echo" });
      parser.messages.push({ role: "user", content: "fix the unique parser crash" });
      parser.updatedAt = new Date(Date.now() + 2000).toISOString();
      await fileStore.save(parser);
      const docs = await fileStore.create({ cwd: dir, title: "Docs update", model: "mock/echo" });
      docs.messages.push({ role: "user", content: "update the readme" });
      docs.updatedAt = new Date(Date.now() + 1000).toISOString();
      await fileStore.save(docs);

      assert.deepEqual(
        (await fileStore.search("PARSER")).map((summary) => summary.id),
        [parser.id],
      );
      assert.deepEqual(
        (await fileStore.search("readme")).map((summary) => summary.id),
        [docs.id],
      );
      assert.deepEqual(await fileStore.search("parser readme"), []);
      assert.equal((await fileStore.search("")).length, 2);
      assert.deepEqual(
        (await fileStore.search("")).map((summary) => summary.id),
        [parser.id, docs.id],
      );

      const browserStore = new BrowserSessionStore();
      const localA = await browserStore.create({ title: "Auth refactor", model: "mock/echo" });
      localA.messages.push({ role: "user", content: "rotate the session token" });
      await browserStore.save(localA);
      const localB = await browserStore.create({ title: "Release notes", model: "mock/echo" });
      localB.messages.push({ role: "user", content: "summarize the changelog" });
      await browserStore.save(localB);

      assert.deepEqual(
        (await browserStore.search("token")).map((summary) => summary.id),
        [localA.id],
      );
      assert.deepEqual(
        (await browserStore.search("CHANGELOG")).map((summary) => summary.id),
        [localB.id],
      );
      assert.deepEqual(await browserStore.search("token changelog"), []);
      assert.equal((await browserStore.search("")).length, 2);
    } finally {
      for (const key of safeStorage.keys("freecode.session.")) {
        if (!keysBefore.includes(key)) safeStorage.remove(key);
      }
      await removeTempDir(dir);
    }
  });

  it("searches sessions from the CLI with text and JSON output", async () => {
    const dir = await makeTempDir();
    try {
      const dataDir = path.join(dir, "data");
      const store = new FileSessionStore(path.join(dataDir, "sessions"));
      const parser = await store.create({ cwd: dir, title: "Parser bug", model: "mock/echo" });
      parser.messages.push({ role: "user", content: "fix the unique parser crash" });
      parser.updatedAt = new Date(Date.now() + 2000).toISOString();
      await store.save(parser);
      const docs = await store.create({ cwd: dir, title: "Docs update", model: "mock/echo" });
      docs.messages.push({ role: "user", content: "update the readme" });
      docs.updatedAt = new Date(Date.now() + 1000).toISOString();
      await store.save(docs);
      const env = baseEnv({
        HOME: path.join(dir, "home"),
        FREECODE_CONFIG_DIR: path.join(dir, "config"),
        FREECODE_DATA_DIR: dataDir,
      });

      const human = await runCli(["sessions", "search", "unique", "parser"], { cwd: dir, env });
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, new RegExp(parser.id));
      assert.match(human.stdout, /Parser bug/);
      assert.equal(human.stdout.includes(docs.id), false);

      const json = await runCli(["sessions", "search", "readme", "--json"], { cwd: dir, env });
      assert.equal(json.code, 0, json.stderr);
      const parsed = JSON.parse(json.stdout) as { query: string; sessions: SessionSummary[] };
      assert.equal(parsed.query, "readme");
      assert.deepEqual(
        parsed.sessions.map((summary) => summary.id),
        [docs.id],
      );

      const alias = await runCli(["sessions", "find", "unique"], { cwd: dir, env });
      assert.equal(alias.code, 0, alias.stderr);
      assert.match(alias.stdout, new RegExp(parser.id));

      const none = await runCli(["sessions", "search", "zzzz"], { cwd: dir, env });
      assert.equal(none.code, 0, none.stderr);
      assert.match(none.stdout, /No sessions matching "zzzz"\./);

      const missing = await runCli(["sessions", "search"], { cwd: dir, env });
      assert.notEqual(missing.code, 0);
      assert.match(missing.stderr, /Usage: freecode sessions search <query>/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("filters sessions through the server API and remote client", async () => {
    const dir = await makeTempDir();
    const server = await startServer({
      cwd: dir,
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(dir, "data"),
      config: { model: "mock/echo" },
      env: baseEnv({
        FREECODE_CONFIG_DIR: path.join(dir, "config"),
        FREECODE_DATA_DIR: path.join(dir, "data"),
      }),
    });
    try {
      const create = async (title: string): Promise<Session> => {
        const response = await fetch(`${server.url}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title, model: "mock/echo" }),
        });
        assert.equal(response.status, 201);
        return ((await response.json()) as { session: Session }).session;
      };
      await create("Alpha task");
      await create("Beta docs");
      const alpha = await create("Gamma check");
      const prompt = await fetch(`${server.url}/api/sessions/${alpha.id}/prompt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "unique needle phrase", stream: false }),
      });
      assert.equal(prompt.status, 200);

      const search = async (query: string): Promise<SessionSummary[]> => {
        const response = await fetch(`${server.url}/api/sessions?${query}`);
        assert.equal(response.status, 200);
        return ((await response.json()) as { sessions: SessionSummary[] }).sessions;
      };
      assert.deepEqual(
        (await search("q=needle")).map((summary) => summary.id),
        [alpha.id],
      );
      assert.deepEqual(
        (await search("q=alpha")).map((summary) => summary.title),
        ["Alpha task"],
      );
      assert.deepEqual(await search("q=doesnotexist"), []);
      assert.equal((await search("q=task")).length, 1);
      assert.equal((await search(`cwd=${encodeURIComponent(dir)}`)).length, 3);

      const remoteMatch = await listRemoteSessions(server.url, "", { query: "needle" });
      assert.deepEqual(
        remoteMatch.map((summary) => summary.id),
        [alpha.id],
      );
      const remoteAll = await listRemoteSessions(server.url, "");
      assert.equal(remoteAll.length, 3);
      const remoteNone = await listRemoteSessions(server.url, "", { query: "missing-term" });
      assert.deepEqual(remoteNone, []);
    } finally {
      await server.close();
      await removeTempDir(dir);
    }
  });
});
