import type { FsEntry, WorkspaceFs } from "./fs-types.ts";

export const DEFAULT_IGNORED_DIRS = new Set([".git", "node_modules", ".freecode"]);

export async function* walkFiles(
  fs: WorkspaceFs,
  root: string,
  options: { ignoredDirs?: Set<string>; maxEntries?: number } = {},
): AsyncGenerator<FsEntry> {
  const ignored = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const maxEntries = options.maxEntries ?? 50_000;
  let visited = 0;
  const stack: string[] = [root];
  const seenDirs = new Set<string>();

  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    let entries: FsEntry[];
    try {
      entries = await fs.readDir(dir);
    } catch {
      continue;
    }
    // Push directories in reverse so traversal is alphabetical.
    const dirs: string[] = [];
    for (const entry of entries) {
      if (entry.symlink) continue;
      if (entry.type === "dir") {
        if (ignored.has(entry.name)) continue;
        dirs.push(entry.path);
      } else {
        visited++;
        if (visited > maxEntries) return;
        yield entry;
      }
    }
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]!);
  }
}
