#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildLiteBundle } from "./lite-bundle.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let outArg;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out" || args[i] === "-o") {
    outArg = args[++i];
    if (outArg === undefined) {
      process.stderr.write(`${args[i - 1]} requires a file path\n`);
      process.exit(1);
    }
  } else if (args[i]?.startsWith("--out=")) {
    outArg = args[i].slice("--out=".length);
  } else if (args[i] === "-h" || args[i] === "--help") {
    process.stdout.write(
      "Usage: node scripts/build-sea.mjs [--out <file>]\n" +
        "Builds a native single executable using Node's SEA support and postject.\n" +
        "The binary runs on the same OS/architecture and Node major version as the build machine.\n" +
        "Default output: dist/freecode (dist/freecode.exe on Windows).\n",
    );
    process.exit(0);
  } else {
    process.stderr.write(`Unknown argument: ${args[i]}\n`);
    process.exit(1);
  }
}

const postjectCli = path.join(root, "node_modules", "postject", "dist", "cli.js");
try {
  await fs.access(postjectCli);
} catch {
  process.stderr.write(
    "postject is required for native SEA builds. Run `npm install` first (it is a devDependency).\n",
  );
  process.exit(1);
}

const defaultName = process.platform === "win32" ? "freecode.exe" : "freecode";
const outfile = path.resolve(process.cwd(), outArg ?? path.join(root, "dist", defaultName));
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "freecode-sea-"));
const fuse = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture
      ? `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
      : "";
    throw new Error(
      `${path.basename(command)} failed with exit code ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  return result;
}

try {
  const cjsBundle = path.join(tmpDir, "freecode-sea.cjs");
  await buildLiteBundle({ root, outfile: cjsBundle, format: "cjs" });
  // src/cli.ts starts with a shebang, which esbuild preserves; SEA's main script does not need it.
  const bundleSource = await fs.readFile(cjsBundle, "utf8");
  if (bundleSource.startsWith("#!")) {
    await fs.writeFile(cjsBundle, bundleSource.replace(/^#![^\n]*\n/, ""), "utf8");
  }

  const blobPath = path.join(tmpDir, "sea-prep.blob");
  const configPath = path.join(tmpDir, "sea-config.json");
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        main: cjsBundle,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  process.stdout.write("Generating Node SEA blob…\n");
  run(process.execPath, ["--experimental-sea-config", configPath], { capture: true });

  await fs.mkdir(path.dirname(outfile), { recursive: true });
  await fs.copyFile(process.execPath, outfile);
  const mode = (await fs.stat(outfile)).mode;
  await fs.chmod(outfile, mode | 0o111);

  if (process.platform === "darwin") {
    // macOS refuses to inject sections into a signed binary.
    spawnSync("codesign", ["--remove-signature", outfile], { stdio: "ignore" });
  }

  process.stdout.write("Injecting SEA blob with postject…\n");
  const injectArgs = [
    postjectCli,
    outfile,
    "NODE_SEA_BLOB",
    blobPath,
    "--sentinel-fuse",
    fuse,
  ];
  if (process.platform === "darwin") injectArgs.push("--macho-segment-name", "NODE_SEA");
  run(process.execPath, injectArgs, { capture: true });

  const stat = await fs.stat(outfile);
  process.stdout.write(
    `Built native FreeCode executable -> ${outfile} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)\n` +
      "Run it with: " +
      JSON.stringify(outfile) +
      " --version\n" +
      "This binary is platform/architecture specific; build on each target OS (or in CI) to cross-distribute.\n",
  );
} finally {
  await fs.rm(tmpDir, { recursive: true, force: true });
}
