import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

/** Make sure dist/web is current before embedding assets. */
export async function ensureWebBuild(root) {
  const result = spawnSync(process.execPath, [path.join(root, "scripts", "build-web.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error("scripts/build-web.mjs failed while preparing embedded web assets");
  }
  return path.join(root, "dist", "web");
}

/** Collect text/binary web assets as base64 strings keyed by POSIX relative path. */
export async function collectWebAssets(webDir) {
  const assets = {};
  async function walk(dir, prefix) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        // Source maps are not needed in an embedded single-file executable.
        if (rel.endsWith(".map")) continue;
        const data = await fs.readFile(full);
        assets[rel] = data.toString("base64");
      }
    }
  }
  await walk(webDir, "");
  if (!assets["index.html"]) {
    throw new Error(`No index.html found in ${webDir}; run scripts/build-web.mjs first.`);
  }
  return assets;
}

function embeddedWebPlugin(assets) {
  return {
    name: "freecode-embedded-web",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /(^|\/)embedded-web\.ts$/ }, (args) => ({
        path: args.path,
        namespace: "freecode-embedded-web",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "freecode-embedded-web" }, () => ({
        contents: `export const EMBEDDED_WEB_ASSETS = ${JSON.stringify(assets)};\n`,
        loader: "js",
      }));
    },
  };
}

/**
 * Bundle the CLI, server, agent, and web UI into one self-contained script.
 * `format: "esm"` produces the runnable `freecode-lite.mjs`; "cjs" is used as
 * the SEA payload because Node single-executable applications require CJS.
 */
export async function buildLiteBundle(options) {
  const { root, outfile, format = "esm", banner } = options;
  const webDir = await ensureWebBuild(root);
  const assets = await collectWebAssets(webDir);
  await fs.mkdir(path.dirname(outfile), { recursive: true });
  const define =
    format === "cjs" ? { "import.meta.url": '"file:///"' } : undefined;
  await build({
    entryPoints: [path.join(root, "src", "cli.ts")],
    bundle: true,
    platform: "node",
    format,
    target: "node20",
    outfile,
    banner: banner ? { js: banner } : undefined,
    define,
    sourcemap: false,
    minify: false,
    legalComments: "none",
    plugins: [embeddedWebPlugin(assets)],
    logLevel: "warning",
  });
  return { outfile, assets: Object.keys(assets).length };
}
