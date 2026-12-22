import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runScript(script: string, args: string[]) {
  return spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

describe("build tooling", () => {
  it("prints usage for lite, SEA, and APK builders", () => {
    const lite = runScript("build-lite.mjs", ["--help"]);
    assert.equal(lite.status, 0, lite.stderr);
    assert.match(lite.stdout, /Usage: node scripts\/build-lite\.mjs/);
    assert.match(lite.stdout, /single-file/i);

    const sea = runScript("build-sea.mjs", ["--help"]);
    assert.equal(sea.status, 0, sea.stderr);
    assert.match(sea.stdout, /Usage: node scripts\/build-sea\.mjs/);
    assert.match(sea.stdout, /single executable/i);

    const apk = runScript("build-apk.mjs", ["--help"]);
    assert.equal(apk.status, 0, apk.stderr);
    assert.match(apk.stdout, /Usage: node scripts\/build-apk\.mjs/);
    assert.match(apk.stdout, /--bootstrap-sdk/);
    assert.match(apk.stdout, /--keystore/);
  });

  it("rejects unknown options and missing values with clear errors", () => {
    for (const script of ["build-lite.mjs", "build-sea.mjs", "build-apk.mjs"]) {
      const unknown = runScript(script, ["--definitely-not-an-option"]);
      assert.equal(unknown.status, 1, `${script} should reject unknown options`);
      assert.match(unknown.stderr, /Unknown argument: --definitely-not-an-option/);
    }
    const liteMissing = runScript("build-lite.mjs", ["--out"]);
    assert.equal(liteMissing.status, 1);
    assert.match(liteMissing.stderr, /--out requires a file path/);
    const seaMissing = runScript("build-sea.mjs", ["--out"]);
    assert.equal(seaMissing.status, 1);
    assert.match(seaMissing.stderr, /--out requires a file path/);
    const apkMissing = runScript("build-apk.mjs", ["--sdk"]);
    assert.equal(apkMissing.status, 1);
    assert.match(apkMissing.stderr, /--sdk requires a value/);
  });

  it("ships the Android WebView shell with bundled asset routing", async () => {
    const manifest = await fs.readFile(path.join(root, "android", "AndroidManifest.xml"), "utf8");
    assert.match(manifest, /package="dev\.freecode\.app"/);
    assert.match(manifest, /android\.permission\.INTERNET/);
    assert.match(manifest, /android:name="\.MainActivity"/);
    assert.match(manifest, /android:usesCleartextTraffic="true"/);

    const activity = await fs.readFile(
      path.join(root, "android", "src", "dev", "freecode", "app", "MainActivity.java"),
      "utf8",
    );
    assert.match(activity, /appassets\.androidplatform\.net/);
    assert.match(activity, /shouldInterceptRequest/);
    assert.match(activity, /getAssets\(\)\.open\("web\/"/);
    assert.match(activity, /setDomStorageEnabled\(true\)/);
  });
});
