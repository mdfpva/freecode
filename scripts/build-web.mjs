import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staticDir = path.join(root, "static");
const webOut = path.join(root, "dist", "web");

await rm(webOut, { recursive: true, force: true });
await mkdir(webOut, { recursive: true });
await cp(staticDir, webOut, { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "web", "app.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2020", "safari14"],
  outfile: path.join(webOut, "app.js"),
  sourcemap: true,
  minify: false,
  logLevel: "info",
});
