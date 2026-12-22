import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { NodeWorkspaceFs } from "../src/node/node-fs.ts";
import { createBashTool } from "../src/node/tools/bash.ts";
import { loadInstructions } from "../src/node/instructions.ts";
import { loadConfig } from "../src/node/config.ts";
import { FileSessionStore } from "../src/node/session-store.ts";
import { getConfigDir, getDataDir, getSessionsDir } from "../src/node/paths.ts";
import { createNodeRuntime, createNodeTooling } from "../src/node/runtime.ts";
import { createSession } from "../src/core/session.ts";
import { makeTempDir, removeTempDir } from "./helpers.ts";

const isWindows = process.platform === "win32";

async function writeFileEnsured(filePath: string, content: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
}

describe("NodeWorkspaceFs", () => {
  it("reads, writes, stats, and lists files under its root", async () => {
    const dir = await makeTempDir();
    try {
      await writeFileEnsured(path.join(dir, "hello.txt"), "hello");
      await writeFileEnsured(path.join(dir, "sub", "b.txt"), "bee");
      await writeFileEnsured(path.join(dir, "binary.bin"), Buffer.from([0, 1, 2, 0, 3]));
      const vfs = new NodeWorkspaceFs(dir);

      assert.equal(await vfs.readFile("hello.txt"), "hello");
      assert.equal(await vfs.readFile("/sub/b.txt"), "bee");
      await assert.rejects(() => vfs.readFile("binary.bin"), /Cannot read binary file/);
      await assert.rejects(() => vfs.readFile("missing.txt"), /File not found/);
      await assert.rejects(() => vfs.readFile("sub"), /Not a file|EISDIR/);

      const rootEntries = await vfs.readDir("/");
      assert.deepEqual(
        rootEntries.map((entry) => [entry.name, entry.type]),
        [
          ["sub", "dir"],
          ["binary.bin", "file"],
          ["hello.txt", "file"],
        ],
      );
      assert.equal((await vfs.stat("/sub"))?.type, "dir");
      assert.equal((await vfs.stat("/hello.txt"))?.size, 5);
      assert.equal(await vfs.stat("/nope"), null);

      await vfs.writeFile("/nested/deep/new.txt", "written");
      assert.equal(await fs.readFile(path.join(dir, "nested", "deep", "new.txt"), "utf8"), "written");
      await assert.rejects(() => vfs.writeFile("/", "x"), /workspace root/);
      assert.throws(() => vfs.resolve("../outside"), /escapes/);
      assert.throws(() => vfs.resolve(".."), /escapes/);
      assert.equal(vfs.resolve("/sub/b.txt"), path.join(dir, "sub", "b.txt"));
    } finally {
      await removeTempDir(dir);
    }
  });

  it("marks symlinks and keeps tool traversal inside the root", async () => {
    if (isWindows) return;
    const dir = await makeTempDir();
    const outside = await makeTempDir();
    try {
      await writeFileEnsured(path.join(dir, "real.txt"), "real");
      await writeFileEnsured(path.join(outside, "secret.txt"), "secret");
      await fs.symlink(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
      await fs.symlink(outside, path.join(dir, "linkdir"));
      const vfs = new NodeWorkspaceFs(dir);
      const entries = await vfs.readDir("/");
      const link = entries.find((entry) => entry.name === "link.txt");
      assert.equal(link?.symlink, true);
      const linkdir = entries.find((entry) => entry.name === "linkdir");
      assert.equal(linkdir?.symlink, true);

      const tooling = createNodeTooling(dir);
      const glob = tooling.tools.get("glob")!;
      const result = await glob.execute({ pattern: "**/*.txt" }, { cwd: dir, sessionId: "ses" });
      assert.match(result.output, /real\.txt/);
      assert.doesNotMatch(result.output, /link\.txt|linkdir|secret/);
    } finally {
      await removeTempDir(dir);
      await removeTempDir(outside);
    }
  });
});

describe("bash tool", () => {
  it("runs commands, captures output and exit codes", async () => {
    const dir = await makeTempDir();
    try {
      await writeFileEnsured(path.join(dir, "sub", "a.txt"), "inside sub\n");
      const bash = createBashTool({ rootDir: dir });
      const ctx = { cwd: dir, sessionId: "ses" };
      if (isWindows) {
        const echo = await bash.execute({ command: "echo hello" }, ctx);
        assert.equal(echo.isError, false);
        assert.match(echo.output, /hello/);
        const fail = await bash.execute({ command: "exit /b 3" }, ctx);
        assert.equal(fail.isError, true);
        assert.match(fail.output, /exit code: 3/);
        return;
      }
      const echo = await bash.execute({ command: "echo hello" }, ctx);
      assert.equal(echo.output, "hello\n");
      assert.equal(echo.isError, false);

      const fail = await bash.execute({ command: "echo out; echo err 1>&2; exit 3" }, ctx);
      assert.equal(fail.isError, true);
      assert.match(fail.output, /out/);
      assert.match(fail.output, /\[stderr\]\nerr/);
      assert.match(fail.output, /\[exit code: 3\]/);

      const silent = await bash.execute({ command: "true" }, ctx);
      assert.equal(silent.output, "(no output)");
      assert.equal(silent.isError, false);

      const inSub = await bash.execute({ command: "cat a.txt", workdir: "sub" }, ctx);
      assert.equal(inSub.output, "inside sub\n");
      const fromRoot = await bash.execute({ command: "cat sub/a.txt", workdir: "." }, ctx);
      assert.equal(fromRoot.output, "inside sub\n");

      await assert.rejects(() => bash.execute({ command: "echo x", workdir: "missing" }, ctx), /not a directory/);
      await assert.rejects(() => bash.execute({ command: "echo x", workdir: "../x" }, ctx), /escapes/);
      await assert.rejects(() => bash.execute({ command: "echo x", timeout: -1 }, ctx), /positive number/);
      await assert.rejects(() => bash.execute({}, ctx), /must be a string/);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("enforces timeouts, aborts, and output caps", async () => {
    if (isWindows) return;
    const dir = await makeTempDir();
    try {
      const ctx = { cwd: dir, sessionId: "ses" };
      const bash = createBashTool({ rootDir: dir, maxOutputChars: 500 });
      const started = Date.now();
      const timedOut = await bash.execute({ command: "sleep 5", timeout: 150 }, ctx);
      assert.equal(timedOut.isError, true);
      assert.match(timedOut.output, /timed out after 150ms/);
      assert.ok(Date.now() - started < 3000);

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 60);
      const abortedStart = Date.now();
      const aborted = await bash.execute({ command: "sleep 5" }, { ...ctx, signal: controller.signal });
      assert.equal(aborted.isError, true);
      assert.match(aborted.output, /Command aborted/);
      assert.ok(Date.now() - abortedStart < 3000);

      const preAborted = new AbortController();
      preAborted.abort();
      const skipped = await bash.execute({ command: "echo never" }, { ...ctx, signal: preAborted.signal });
      assert.equal(skipped.isError, true);
      assert.match(skipped.output, /aborted/i);

      const noisy = await bash.execute(
        { command: "head -c 4000 /dev/zero | tr '\\0' 'a'" },
        ctx,
      );
      assert.equal(noisy.isError, false);
      assert.match(noisy.output, /output truncated/);
      assert.ok(noisy.output.length < 700, `expected capped output, got ${noisy.output.length}`);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("exposes permission metadata and summaries", () => {
    const bash = createBashTool({ rootDir: "/tmp" });
    assert.equal(bash.definition.name, "bash");
    assert.equal(bash.permission, "bash");
    assert.equal(bash.summarize?.({ command: "npm test" }), "npm test");
    const long = "x".repeat(150);
    assert.equal(bash.summarize?.({ command: long })?.length, 100);
  });
});

describe("paths and config loading", () => {
  it("resolves config and data directories from environment", () => {
    assert.equal(getConfigDir({ FREECODE_CONFIG_DIR: "/custom/cfg" }), path.resolve("/custom/cfg"));
    assert.equal(getDataDir({ FREECODE_DATA_DIR: "/custom/data" }), path.resolve("/custom/data"));
    assert.equal(getConfigDir({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" }), "/xdg/freecode");
    assert.equal(getDataDir({ XDG_DATA_HOME: "/xdgdata", HOME: "/home/u" }), "/xdgdata/freecode");
    assert.equal(getConfigDir({ HOME: "/home/u" }), "/home/u/.config/freecode");
    assert.equal(getDataDir({ HOME: "/home/u" }), "/home/u/.local/share/freecode");
    assert.equal(
      getSessionsDir({ FREECODE_DATA_DIR: "/data" }),
      path.join(path.resolve("/data"), "sessions"),
    );
  });

  it("merges global and project config and finds project configs in ancestors", async () => {
    const dir = await makeTempDir();
    try {
      const configDir = path.join(dir, "config");
      const dataDir = path.join(dir, "data");
      const projectDir = path.join(dir, "project");
      const nestedDir = path.join(projectDir, "src", "deep");
      const env = { FREECODE_CONFIG_DIR: configDir, FREECODE_DATA_DIR: dataDir };
      const globalPath = path.join(configDir, "config.json");
      const projectPath = path.join(projectDir, "freecode.json");
      await writeFileEnsured(
        globalPath,
        JSON.stringify({
          model: "mock/echo",
          provider: { openai: { apiKey: "global-key" }, custom: { type: "openai", baseURL: "http://x" } },
          permission: { edit: "allow" },
          instructions: ["A.md"],
        }),
      );
      await writeFileEnsured(
        projectPath,
        JSON.stringify({
          provider: { openai: { apiKey: "project-key" } },
          permission: { bash: "deny" },
          instructions: ["A.md", "B.md"],
        }),
      );
      await fs.mkdir(nestedDir, { recursive: true });

      const loaded = await loadConfig({ cwd: nestedDir, env });
      assert.deepEqual(loaded.sources, [globalPath, projectPath]);
      assert.equal(loaded.projectPath, projectPath);
      assert.equal(loaded.config.model, "mock/echo");
      assert.equal(loaded.config.provider?.openai?.apiKey, "project-key");
      assert.equal(loaded.config.provider?.custom?.baseURL, "http://x");
      assert.deepEqual(loaded.config.permission, { edit: "allow", bash: "deny" });
      assert.deepEqual(loaded.config.instructions, ["A.md", "B.md"]);
      assert.equal(loaded.configDir, configDir);
      assert.equal(loaded.dataDir, dataDir);

      const emptyEnv = {
        FREECODE_CONFIG_DIR: path.join(dir, "empty-config"),
        FREECODE_DATA_DIR: path.join(dir, "empty-data"),
      };
      const noConfig = await loadConfig({ cwd: dir, env: emptyEnv });
      assert.deepEqual(noConfig.sources, []);

      const explicitPath = path.join(dir, "explicit.json");
      await writeFileEnsured(explicitPath, JSON.stringify({ model: "mock/other" }));
      const explicit = await loadConfig({ cwd: nestedDir, configPath: explicitPath, env });
      assert.deepEqual(explicit.sources, [explicitPath]);
      assert.equal(explicit.config.model, "mock/other");
      assert.equal(explicit.config.provider, undefined);
      const viaEnv = await loadConfig({ cwd: nestedDir, env: { ...env, FREECODE_CONFIG: explicitPath } });
      assert.equal(viaEnv.config.model, "mock/other");
    } finally {
      await removeTempDir(dir);
    }
  });

  it("reports clear errors for invalid config files", async () => {
    const dir = await makeTempDir();
    try {
      const env = { FREECODE_CONFIG_DIR: path.join(dir, "cfg"), FREECODE_DATA_DIR: path.join(dir, "data") };
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: "missing.json", env }),
        /Config file not found/,
      );
      const badJson = path.join(dir, "bad.json");
      await writeFileEnsured(badJson, "{ nope");
      await assert.rejects(() => loadConfig({ cwd: dir, configPath: badJson, env }), /Failed to parse JSON/);
      const arrayJson = path.join(dir, "array.json");
      await writeFileEnsured(arrayJson, "[]");
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: arrayJson, env }),
        /must contain a JSON object/,
      );
      const badPermission = path.join(dir, "perm.json");
      await writeFileEnsured(badPermission, JSON.stringify({ permission: { edit: "sometimes" } }));
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badPermission, env }),
        /permission\.edit must be "ask", "allow", or "deny"/,
      );
      const badInstructions = path.join(dir, "instr.json");
      await writeFileEnsured(badInstructions, JSON.stringify({ instructions: "AGENTS.md" }));
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badInstructions, env }),
        /"instructions" must be an array of strings/,
      );
      const badModel = path.join(dir, "model.json");
      await writeFileEnsured(badModel, JSON.stringify({ model: 42 }));
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badModel, env }),
        /"model" must be a string/,
      );
      const badAuto = path.join(dir, "auto.json");
      await writeFileEnsured(badAuto, JSON.stringify({ autoApprove: "yes" }));
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badAuto, env }),
        /"autoApprove" must be a boolean/,
      );
      const badAccounts = path.join(dir, "accounts.json");
      await writeFileEnsured(
        badAccounts,
        JSON.stringify({ provider: { openai: { accounts: [{ apiKey: "k", label: 3 }] } } }),
      );
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badAccounts, env }),
        /provider\.openai\.accounts\[0\]\.label must be a string/,
      );
      const badAccountsShape = path.join(dir, "accounts-shape.json");
      await writeFileEnsured(
        badAccountsShape,
        JSON.stringify({ provider: { openai: { accounts: "nope" } } }),
      );
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badAccountsShape, env }),
        /provider\.openai\.accounts must be an array/,
      );
      const badProviderType = path.join(dir, "provider-type.json");
      await writeFileEnsured(
        badProviderType,
        JSON.stringify({ provider: { local: { type: "weird", baseURL: "http://x" } } }),
      );
      await assert.rejects(
        () => loadConfig({ cwd: dir, configPath: badProviderType, env }),
        /provider\.local\.type must be/,
      );
      const goodAccounts = path.join(dir, "good-accounts.json");
      await writeFileEnsured(
        goodAccounts,
        JSON.stringify({
          provider: {
            openai: {
              apiKey: "primary",
              accounts: [{ label: "work", apiKey: "secondary" }, { apiKeyEnv: "OPENAI_ALT" }],
            },
          },
        }),
      );
      const loadedAccounts = await loadConfig({ cwd: dir, configPath: goodAccounts, env });
      assert.equal(loadedAccounts.config.provider?.openai?.accounts?.length, 2);
      assert.equal(loadedAccounts.config.provider?.openai?.accounts?.[0]?.label, "work");
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("instructions loader", () => {
  it("loads global, ancestor, cwd, and CLAUDE.md instruction files in order", async () => {
    const dir = await makeTempDir();
    try {
      const configDir = path.join(dir, "config");
      const root = path.join(dir, "repo");
      const sub = path.join(root, "sub");
      const cwd = path.join(sub, "deep");
      await fs.mkdir(cwd, { recursive: true });
      await writeFileEnsured(path.join(configDir, "AGENTS.md"), "GLOBAL RULES");
      await writeFileEnsured(path.join(root, "AGENTS.md"), "ROOT RULES");
      await writeFileEnsured(path.join(root, "CLAUDE.md"), "ROOT CLAUDE");
      await writeFileEnsured(path.join(sub, "AGENTS.md"), "SUB RULES");
      const env = { FREECODE_CONFIG_DIR: configDir };

      const files = await loadInstructions(cwd, [], env);
      assert.deepEqual(
        files.map((file) => file.content),
        ["GLOBAL RULES", "ROOT RULES", "ROOT CLAUDE", "SUB RULES"],
      );
      assert.equal(files[0]!.path, path.join(configDir, "AGENTS.md"));
      assert.equal(files[1]!.path, path.join(root, "AGENTS.md"));
      assert.equal(files[2]!.path, path.join(root, "CLAUDE.md"));
      assert.equal(files[3]!.path, path.join(sub, "AGENTS.md"));
    } finally {
      await removeTempDir(dir);
    }
  });

  it("loads configured files and glob patterns, skipping duplicates and binaries", async () => {
    const dir = await makeTempDir();
    try {
      const configDir = path.join(dir, "config");
      const root = path.join(dir, "repo");
      const env = { FREECODE_CONFIG_DIR: configDir };
      await writeFileEnsured(path.join(root, "AGENTS.md"), "ROOT");
      await writeFileEnsured(path.join(root, "docs", "rules.md"), "RULES");
      await writeFileEnsured(path.join(root, "docs", "nested", "more.md"), "MORE");
      await writeFileEnsured(path.join(root, "docs", "nested", "skip.txt"), "SKIP");
      await writeFileEnsured(path.join(root, "extra.md"), "EXTRA");
      await writeFileEnsured(path.join(root, "bin", "AGENTS.md"), "BIN\u0000ARY");

      const files = await loadInstructions(root, ["extra.md", "docs/**/*.md", "bin/AGENTS.md"], env);
      const contents = files.map((file) => file.content);
      assert.equal(contents[0], "ROOT");
      assert.ok(contents.includes("EXTRA"));
      assert.ok(contents.includes("RULES"));
      assert.ok(contents.includes("MORE"));
      assert.ok(!contents.includes("SKIP"));
      assert.ok(!contents.some((content) => content.includes("BIN")));
      assert.equal(contents.filter((content) => content === "EXTRA").length, 1);
      const extra = files.find((file) => file.content === "EXTRA");
      assert.equal(extra?.path, "extra.md");
      const rules = files.find((file) => file.content === "RULES");
      assert.equal(rules?.path, "docs/rules.md");

      await assert.rejects(() => loadInstructions(root, ["nope.md"], env), /Instruction file not found/);
      const truncated = path.join(root, "big.md");
      await writeFileEnsured(truncated, "x".repeat(70_000));
      const big = await loadInstructions(root, ["big.md"], env);
      const bigFile = big.find((file) => file.path === "big.md");
      assert.ok(bigFile);
      assert.match(bigFile!.content, /truncated at 64000 bytes/);
      assert.ok(bigFile!.content.length < 65_000);
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("FileSessionStore", () => {
  it("creates, saves, lists, loads, and deletes sessions", async () => {
    const dir = await makeTempDir();
    try {
      const store = new FileSessionStore(path.join(dir, "sessions"));
      const first = await store.create({ cwd: "/work/a", model: "mock/echo" });
      const second = await store.create({ cwd: "/work/b", title: "Second" });
      assert.equal(first.model, "mock/echo");
      assert.equal(first.provider, "mock");
      assert.equal(second.title, "Second");

      first.title = "Updated first";
      first.messages.push({ role: "user", content: "hello" });
      first.updatedAt = new Date(Date.now() + 5000).toISOString();
      await store.save(first);

      const loaded = await store.load(first.id);
      assert.equal(loaded?.title, "Updated first");
      assert.equal(loaded?.messages.length, 1);
      assert.equal(await store.load("ses_missing"), null);

      const list = await store.list();
      assert.equal(list.length, 2);
      assert.equal(list[0]!.id, first.id);
      assert.equal(list[0]!.messageCount, 1);
      assert.equal(list[1]!.id, second.id);

      const latestA = await store.latest("/work/a");
      assert.equal(latestA?.id, first.id);
      assert.equal((await store.latest("/work/zzz")), null);
      const latestOverall = await store.latest();
      assert.equal(latestOverall?.id, first.id);

      assert.equal(await store.delete(first.id), true);
      assert.equal(await store.delete(first.id), false);
      assert.equal((await store.list()).length, 1);
    } finally {
      await removeTempDir(dir);
    }
  });

  it("rejects unsafe ids and tolerates corrupted files in listings", async () => {
    const dir = await makeTempDir();
    try {
      const sessionsDir = path.join(dir, "sessions");
      const store = new FileSessionStore(sessionsDir);
      await assert.rejects(() => store.load("../escape"), /Invalid session id/);
      await assert.rejects(() => store.save({ ...createSession(), id: "bad/id" }), /Invalid session id/);
      await store.create({});
      await writeFileEnsured(path.join(sessionsDir, "broken.json"), "{not json");
      await writeFileEnsured(path.join(sessionsDir, "shape.json"), JSON.stringify({ hello: "world" }));
      await writeFileEnsured(path.join(sessionsDir, "ignored.txt"), "ignore");

      const list = await store.list();
      assert.equal(list.length, 1);
      await assert.rejects(() => store.load("broken"), /corrupted/);
      await assert.rejects(() => store.load("shape"), /invalid format/);
    } finally {
      await removeTempDir(dir);
    }
  });
});

describe("node runtime", () => {
  it("assembles tools, instructions, model, and system prompt", async () => {
    const dir = await makeTempDir();
    try {
      const configDir = path.join(dir, "config");
      const root = path.join(dir, "project");
      await writeFileEnsured(path.join(root, "AGENTS.md"), "Project rule: be nice.");
      await writeFileEnsured(path.join(root, "EXTRA.md"), "Extra rule: write tests.");
      const runtime = await createNodeRuntime({
        cwd: root,
        config: { model: "mock/echo", instructions: ["EXTRA.md"], agent: { systemPrompt: "Custom prompt." } },
        env: { FREECODE_CONFIG_DIR: configDir, FREECODE_DATA_DIR: path.join(dir, "data") },
      });
      assert.equal(runtime.model.ref, "mock/echo");
      assert.equal(runtime.provider.id, "mock");
      assert.equal(runtime.cwd, root);
      assert.ok(runtime.tools.names().includes("bash"));
      assert.ok(runtime.tools.names().includes("read"));
      assert.ok(runtime.systemPrompt.includes("Project rule: be nice."));
      assert.ok(runtime.systemPrompt.includes("Extra rule: write tests."));
      assert.ok(runtime.systemPrompt.includes("Custom prompt."));
      assert.ok(runtime.systemPrompt.includes("FreeCode"));
      assert.ok(runtime.systemPrompt.includes("bash"));
    } finally {
      await removeTempDir(dir);
    }
  });
});
