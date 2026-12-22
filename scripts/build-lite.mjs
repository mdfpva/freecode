#!/usr/bin/env node
import fs from "node:fs/promises";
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
      "Usage: node scripts/build-lite.mjs [--out <file>]\n" +
        "Builds a single-file FreeCode CLI/server/PWA bundle (default: dist/freecode-lite.mjs).\n",
    );
    process.exit(0);
  } else {
    process.stderr.write(`Unknown argument: ${args[i]}\n`);
    process.exit(1);
  }
} 

const outfile = path.resolve(process.cwd(), outArg ?? path.join(root, "dist", "freecode-lite.mjs"));
const { assets } = await buildLiteBundle({
  root,
  outfile,
  format: "esm",
});
await fs.chmod(outfile, 0o755);
const stat = await fs.stat(outfile);
process.stdout.write(
  `Built single-file FreeCode (${assets} embedded web assets) -> ${outfile} (${Math.round(stat.size / 1024)} KB)\n` +
    `Run it with: node ${path.relative(process.cwd(), outfile) || outfile} --version\n` +
    "JavaScript runtime required: Node.js 20+. For a native binary see `npm run build:sea`.\n",
);
