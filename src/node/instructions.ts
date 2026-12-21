import fs from "node:fs/promises";
import path from "node:path";
import type { InstructionFile } from "../core/types.ts";
import { globMatch } from "../core/glob.ts";
import { displayLogicalPath } from "../core/path.ts";
import { NodeWorkspaceFs } from "./node-fs.ts";
import { walkFiles } from "../core/tools/walk.ts";
import { getConfigDir } from "./paths.ts";

const MAX_INSTRUCTION_BYTES = 64_000;

type Env = Record<string, string | undefined>;

async function readInstructionFile(absolutePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(absolutePath);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_INSTRUCTION_BYTES) {
      const handle = await fs.open(absolutePath, "r");
      try {
        const buffer = Buffer.alloc(MAX_INSTRUCTION_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, MAX_INSTRUCTION_BYTES, 0);
        const text = buffer.subarray(0, bytesRead).toString("utf8");
        return `${text}\n... (file truncated at ${MAX_INSTRUCTION_BYTES} bytes)`;
      } finally {
        await handle.close();
      }
    }
    const buffer = await fs.readFile(absolutePath);
    if (buffer.subarray(0, 8000).includes(0)) return null;
    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

function hasGlobMagic(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

export async function loadInstructions(
  cwd: string,
  configuredPatterns: string[] = [],
  env: Env = process.env,
): Promise<InstructionFile[]> {
  const root = path.resolve(cwd);
  const results: InstructionFile[] = [];
  const seenRealPaths = new Set<string>();

  async function addFile(absolutePath: string, label?: string): Promise<boolean> {
    let real: string;
    try {
      real = await fs.realpath(absolutePath);
    } catch {
      return false;
    }
    if (seenRealPaths.has(real)) return false;
    const content = await readInstructionFile(absolutePath);
    if (content === null) return false;
    seenRealPaths.add(real);
    let displayPath = label ?? absolutePath;
    if (!label) {
      const relative = path.relative(root, absolutePath);
      displayPath = relative && !relative.startsWith("..") && !path.isAbsolute(relative)
        ? relative.split(path.sep).join("/")
        : absolutePath;
    }
    results.push({ path: displayPath, content });
    return true;
  }

  const globalInstructions = path.join(getConfigDir(env), "AGENTS.md");
  await addFile(globalInstructions, globalInstructions);

  // Collect ancestors from filesystem root down to cwd so closer instructions win later.
  const ancestors: string[] = [];
  let current = root;
  while (true) {
    ancestors.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    const agents = path.join(dir, "AGENTS.md");
    const claude = path.join(dir, "CLAUDE.md");
    if (await addFile(agents)) {
      // If AGENTS.md exists, CLAUDE.md is still useful if it is a distinct file.
    }
    const agentsReal = await fs.realpath(agents).catch(() => null);
    const claudeReal = await fs.realpath(claude).catch(() => null);
    if (claudeReal && claudeReal !== agentsReal) await addFile(claude);
  }

  for (const rawPattern of configuredPatterns) {
    if (typeof rawPattern !== "string" || rawPattern.trim() === "") continue;
    const pattern = rawPattern.trim();
    if (!hasGlobMagic(pattern)) {
      const target = path.isAbsolute(pattern) ? pattern : path.resolve(root, pattern);
      const added = await addFile(target, pattern);
      if (!added && !seenRealPaths.has(target)) {
        // Distinguish missing vs duplicate is not critical; report missing explicit files.
        const exists = await fs
          .stat(target)
          .then((stat) => stat.isFile())
          .catch(() => false);
        if (!exists) throw new Error(`Instruction file not found: ${pattern}`);
      }
      continue;
    }
    const fsAdapter = new NodeWorkspaceFs(root);
    let addedCount = 0;
    for await (const entry of walkFiles(fsAdapter, "/")) {
      const logical = displayLogicalPath(entry.path);
      if (!globMatch(pattern, logical)) continue;
      if (await addFile(fsAdapter.resolve(entry.path), logical)) {
        addedCount++;
        if (addedCount >= 25) break;
      }
    }
  }

  return results;
}
