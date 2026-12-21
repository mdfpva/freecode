import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { globMatch } from "../src/core/glob.ts";
import {
  displayLogicalPath,
  logicalBasename,
  logicalDirname,
  logicalJoin,
  normalizeLogicalPath,
} from "../src/core/path.ts";

describe("globMatch", () => {
  it("matches simple wildcards within a segment", () => {
    assert.equal(globMatch("*.ts", "index.ts"), true);
    assert.equal(globMatch("*.ts", "src/index.ts"), false);
    assert.equal(globMatch("src/*.ts", "src/index.ts"), true);
    assert.equal(globMatch("src/*.ts", "src/core/index.ts"), false);
    assert.equal(globMatch("file?.txt", "file1.txt"), true);
    assert.equal(globMatch("file?.txt", "file10.txt"), false);
  });

  it("matches globstar across zero or more directories", () => {
    assert.equal(globMatch("**/*.ts", "index.ts"), true);
    assert.equal(globMatch("**/*.ts", "src/index.ts"), true);
    assert.equal(globMatch("**/*.ts", "src/core/deep/file.ts"), true);
    assert.equal(globMatch("**/*.ts", "src/core/file.js"), false);
    assert.equal(globMatch("src/**/test.ts", "src/test.ts"), true);
    assert.equal(globMatch("src/**/test.ts", "src/a/b/test.ts"), true);
    assert.equal(globMatch("src/**", "src/a/b/c.txt"), true);
  });

  it("supports character classes and negated classes", () => {
    assert.equal(globMatch("file[abc].txt", "filea.txt"), true);
    assert.equal(globMatch("file[abc].txt", "filed.txt"), false);
    assert.equal(globMatch("file[!abc].txt", "filed.txt"), true);
    assert.equal(globMatch("file[!abc].txt", "filea.txt"), false);
    assert.equal(globMatch("file[0-9].txt", "file7.txt"), true);
  });

  it("expands brace alternatives", () => {
    assert.equal(globMatch("*.{ts,tsx}", "app.ts"), true);
    assert.equal(globMatch("*.{ts,tsx}", "app.tsx"), true);
    assert.equal(globMatch("*.{ts,tsx}", "app.js"), false);
    assert.equal(globMatch("src/{a,b/c}/*.ts", "src/b/c/main.ts"), true);
    assert.equal(globMatch("*.{ts,js}", "index.js"), true);
  });

  it("normalizes separators and leading ./ or / and trailing slash", () => {
    assert.equal(globMatch("./src/*.ts", "src/a.ts"), true);
    assert.equal(globMatch("/src/*.ts", "src/a.ts"), true);
    assert.equal(globMatch("src\\*.ts", "src/a.ts"), true);
    assert.equal(globMatch("src/", "src/a/b.ts"), true);
    assert.equal(globMatch("src", "src"), true);
  });

  it("does not match dotfiles unless the pattern explicitly starts with a dot", () => {
    assert.equal(globMatch("*", ".env"), false);
    assert.equal(globMatch(".*", ".env"), true);
    assert.equal(globMatch("**/*", ".git/config"), false);
    assert.equal(globMatch("**/.github/**", ".github/workflows/ci.yml"), true);
  });

  it("returns false for empty patterns", () => {
    assert.equal(globMatch("", "anything.ts"), false);
  });
});

describe("logical paths", () => {
  it("normalizes relative, absolute, and Windows-style paths", () => {
    assert.equal(normalizeLogicalPath("src/index.ts"), "/src/index.ts");
    assert.equal(normalizeLogicalPath("/src//a/./b.ts"), "/src/a/b.ts");
    assert.equal(normalizeLogicalPath("src\\a\\b.ts"), "/src/a/b.ts");
    assert.equal(normalizeLogicalPath("a/../b.ts"), "/b.ts");
    assert.equal(normalizeLogicalPath(""), "/");
    assert.equal(normalizeLogicalPath(".", "/src"), "/src");
    assert.equal(normalizeLogicalPath("b.ts", "/src"), "/src/b.ts");
  });

  it("rejects paths that escape the workspace root", () => {
    assert.throws(() => normalizeLogicalPath("../secret"), /escapes the workspace root/);
    assert.throws(() => normalizeLogicalPath("/a/../../b"), /escapes the workspace root/);
  });

  it("formats display paths, basenames, dirnames, and joins", () => {
    assert.equal(displayLogicalPath("/"), ".");
    assert.equal(displayLogicalPath(""), ".");
    assert.equal(displayLogicalPath("/src/a.ts"), "src/a.ts");
    assert.equal(logicalBasename("/src/a.ts"), "a.ts");
    assert.equal(logicalBasename("/"), "");
    assert.equal(logicalDirname("/src/a.ts"), "/src");
    assert.equal(logicalDirname("/a.ts"), "/");
    assert.equal(logicalDirname("/"), "/");
    assert.equal(logicalJoin("/src", "a.ts"), "/src/a.ts");
    assert.equal(logicalJoin("/src", "../b.ts"), "/b.ts");
  });
});
