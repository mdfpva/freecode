import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MemoryWorkspaceFs } from "../src/core/virtual-fs.ts";
import { createFsTools } from "../src/core/tools/fs-tools.ts";
import { createCoreToolRegistry } from "../src/core/tools/registry.ts";
import { htmlToText, createWebFetchTool } from "../src/core/tools/webfetch.ts";
import { readRequestBody, startTestHttpServer } from "./helpers.ts";

function toolByName(tools: ReturnType<typeof createFsTools>, name: string) {
  const tool = tools.find((candidate) => candidate.definition.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  return tool;
}

const context = { cwd: "/", sessionId: "ses_test" };

describe("MemoryWorkspaceFs", () => {
  it("writes, reads, lists, and stats files in nested directories", async () => {
    const fs = new MemoryWorkspaceFs();
    assert.equal((await fs.stat("/"))?.type, "dir");
    await fs.writeFile("/src/a.ts", "export const a = 1;\n");
    await fs.writeFile("/src/nested/b.ts", "b");
    await fs.writeFile("/README.md", "# hi");

    assert.equal(await fs.readFile("src/a.ts"), "export const a = 1;\n");
    const root = await fs.readDir("/");
    assert.deepEqual(
      root.map((entry) => [entry.name, entry.type]),
      [
        ["src", "dir"],
        ["README.md", "file"],
      ],
    );
    const src = await fs.readDir("/src");
    assert.deepEqual(
      src.map((entry) => entry.path),
      ["/src/nested", "/src/a.ts"],
    );
    const stat = await fs.stat("/src/a.ts");
    assert.equal(stat?.type, "file");
    assert.equal(stat?.size, 20);
    assert.equal((await fs.stat("/src"))?.type, "dir");
    assert.equal(await fs.stat("/missing"), null);
    await assert.rejects(() => fs.readFile("/missing"), /File not found/);
  });

  it("rejects writing under an existing file and snapshots round-trip", async () => {
    const fs = new MemoryWorkspaceFs({ "/a.txt": "file" });
    await assert.rejects(() => fs.writeFile("/a.txt/child.txt", "x"), /Not a directory/);
    assert.deepEqual(fs.listAllFiles(), ["/a.txt"]);
    fs.loadSnapshot({ "/x/y.txt": "y", "/bad/../z.txt": "ignored?" });
    assert.equal(await fs.readFile("/x/y.txt"), "y");
    assert.equal(await fs.readFile("/z.txt"), "ignored?");
    assert.deepEqual(fs.snapshot(), { "/x/y.txt": "y", "/z.txt": "ignored?" });
  });
});

describe("workspace file tools", () => {
  it("writes, reads with line numbers, and edits files", async () => {
    const fs = new MemoryWorkspaceFs();
    const tools = createFsTools(fs);
    const write = toolByName(tools, "write");
    const read = toolByName(tools, "read");
    const edit = toolByName(tools, "edit");

    const writeResult = await write.execute(
      { path: "src/app.ts", content: "line1\nline2\nline3\nline2\n" },
      context,
    );
    assert.match(writeResult.output, /Wrote 24 bytes to src\/app\.ts/);
    assert.equal(await fs.readFile("/src/app.ts"), "line1\nline2\nline3\nline2\n");

    const readResult = await read.execute({ path: "/src/app.ts", offset: 2, limit: 2 }, context);
    assert.equal(readResult.output, "2| line2\n3| line3\n... (1 more line; pass offset=4 to continue)");

    const pageResult = await read.execute({ path: "src/app.ts", offset: 4, limit: 10 }, context);
    assert.equal(pageResult.output, "4| line2");

    await assert.rejects(
      () => edit.execute({ path: "src/app.ts", oldString: "line2", newString: "X" }, context),
      /occurs 2 times/,
    );
    const editAll = await edit.execute(
      { path: "src/app.ts", oldString: "line2", newString: "LINE_TWO", replaceAll: true },
      context,
    );
    assert.match(editAll.output, /2 replacements/);
    assert.equal(await fs.readFile("/src/app.ts"), "line1\nLINE_TWO\nline3\nLINE_TWO\n");
    await assert.rejects(
      () => edit.execute({ path: "src/app.ts", oldString: "nope", newString: "x" }, context),
      /oldString not found/,
    );
    await assert.rejects(() => read.execute({ path: "missing.ts" }, context), /File not found/);
    await assert.rejects(() => write.execute({ path: "x.ts" }, context), /must be a string/);
  });

  it("finds files with glob and searches contents with grep", async () => {
    const fs = new MemoryWorkspaceFs({
      "/src/a.ts": "const alpha = 1;\nexport const beta = alpha;\n",
      "/src/lib/b.ts": "export function BETA() {}\n",
      "/README.md": "alpha docs\n",
      "/.hidden/secret.ts": "alpha secret\n",
      "/node_modules/pkg/index.ts": "alpha dependency\n",
    });
    const tools = createFsTools(fs);
    const glob = toolByName(tools, "glob");
    const grep = toolByName(tools, "grep");

    const tsFiles = await glob.execute({ pattern: "**/*.ts" }, context);
    assert.equal(tsFiles.output, "src/a.ts\nsrc/lib/b.ts");
    const scoped = await glob.execute({ pattern: "*.ts", path: "src/lib" }, context);
    assert.equal(scoped.output, "src/lib/b.ts");
    const none = await glob.execute({ pattern: "**/*.rs" }, context);
    assert.equal(none.output, "No files matched.");
    const limited = await glob.execute({ pattern: "**/*.ts", limit: 1 }, context);
    assert.match(limited.output, /1 more matches not shown/);

    const exact = await grep.execute({ pattern: "alpha", include: "**/*.ts" }, context);
    assert.equal(exact.output, "src/a.ts:1: const alpha = 1;\nsrc/a.ts:2: export const beta = alpha;");
    const insensitive = await grep.execute({ pattern: "beta", ignoreCase: true, include: "**/*.ts" }, context);
    assert.match(insensitive.output, /src\/lib\/b\.ts:1/);
    const literal = await grep.execute({ pattern: "BETA()", literal: true }, context);
    assert.equal(literal.output, "src/lib/b.ts:1: export function BETA() {}");
    const noMatch = await grep.execute({ pattern: "zzz" }, context);
    assert.equal(noMatch.output, "No matches found.");
    await assert.rejects(() => grep.execute({ pattern: "(" }, context), /Invalid regular expression/);
    await assert.rejects(() => grep.execute({ pattern: "alpha", maxResults: 0 }, context), /positive integer/);
  });

  it("hides binary content from read and grep", async () => {
    const fs = new MemoryWorkspaceFs({ "/bin.dat": "abc\u0000def", "/ok.txt": "text" });
    const tools = createFsTools(fs);
    await assert.rejects(() => toolByName(tools, "read").execute({ path: "bin.dat" }, context), /binary/);
    const grep = await toolByName(tools, "grep").execute({ pattern: "." }, context);
    assert.match(grep.output, /ok\.txt/);
    assert.doesNotMatch(grep.output, /bin\.dat/);
  });
});

describe("tool registry and webfetch", () => {
  it("registers core tools with valid schemas", () => {
    const registry = createCoreToolRegistry(new MemoryWorkspaceFs());
    assert.deepEqual(registry.names(), ["read", "write", "edit", "glob", "grep", "webfetch"]);
    for (const definition of registry.definitions()) {
      assert.equal(definition.parameters.type, "object");
      assert.ok(definition.description.length > 10);
    }
    assert.throws(() => registry.register(registry.get("read")!), /Duplicate tool name/);
  });

  it("converts HTML to text without scripts or styles", () => {
    const html = `
      <html><head><style>.x { color: red; }</style><script>alert("x")</script></head>
      <body><h1>Title &amp; More</h1><p>Hello <b>world</b>&nbsp;!</p><ul><li>One</li><li>Two</li></ul>
      <!-- comment --></body></html>`;
    const text = htmlToText(html);
    assert.match(text, /Title & More/);
    assert.match(text, /Hello world !/);
    assert.match(text, /- One/);
    assert.doesNotMatch(text, /alert|color: red|comment/);
  });

  it("fetches text, raw HTML, and reports HTTP errors using a local server", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      if (req.url === "/page") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><h1>Docs</h1><p>Hello &lt;freecode&gt;</p><script>bad()</script></body></html>");
      } else if (req.url === "/raw") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>raw</p>");
      } else if (req.url === "/text") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("plain text");
      } else {
        res.writeHead(404, { "content-type": "text/html" });
        res.end("<h1>Missing</h1>");
      }
    });
    try {
      const webfetch = createWebFetchTool();
      const page = await webfetch.execute({ url: `${server.url}/page` }, context);
      assert.equal(page.isError, undefined);
      assert.match(page.output, /Docs/);
      assert.match(page.output, /Hello <freecode>/);
      assert.doesNotMatch(page.output, /bad\(\)/);

      const raw = await webfetch.execute({ url: `${server.url}/raw`, format: "html" }, context);
      assert.equal(raw.output, "<p>raw</p>");
      const text = await webfetch.execute({ url: `${server.url}/text` }, context);
      assert.equal(text.output, "plain text");
      const missing = await webfetch.execute({ url: `${server.url}/nope` }, context);
      assert.equal(missing.isError, true);
      assert.match(missing.output, /HTTP 404/);
      assert.match(missing.output, /Missing/);
      await assert.rejects(() => webfetch.execute({ url: "file:///etc/passwd" }, context), /Only http/);
      await assert.rejects(() => webfetch.execute({ url: "not a url" }, context), /Invalid URL/);
      await assert.rejects(
        () => webfetch.execute({ url: `${server.url}/page`, format: "xml" }, context),
        /must be one of/,
      );
    } finally {
      await server.close();
    }
  });

  it("supports POST requests", async () => {
    const server = await startTestHttpServer(async (req, res) => {
      const body = await readRequestBody(req);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${req.method}:${body}`);
    });
    try {
      const response = await fetch(`${server.url}/echo`, { method: "POST", body: "hi" });
      assert.equal(await response.text(), "POST:hi");
    } finally {
      await server.close();
    }
  });
});
