import type { FsEntry, WorkspaceFs } from "./tools/fs-types.ts";
import { displayLogicalPath, logicalBasename, logicalDirname, normalizeLogicalPath } from "./path.ts";

interface MemoryFile {
  content: string;
  mtimeMs: number;
}

const encoder = new TextEncoder();

export class MemoryWorkspaceFs implements WorkspaceFs {
  private files = new Map<string, MemoryFile>();

  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [filePath, content] of Object.entries(initial)) {
        const normalized = normalizeLogicalPath(filePath);
        this.files.set(normalized, { content, mtimeMs: Date.now() });
      }
    }
  }

  async readFile(filePath: string): Promise<string> {
    const normalized = normalizeLogicalPath(filePath);
    const entry = this.files.get(normalized);
    if (!entry) {
      throw new Error(`File not found: ${displayLogicalPath(normalized)}`);
    }
    return entry.content;
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const normalized = normalizeLogicalPath(filePath);
    if (normalized === "/") throw new Error("Cannot write to workspace root");
    let ancestor = logicalDirname(normalized);
    while (ancestor !== "/") {
      if (this.files.has(ancestor)) {
        throw new Error(`Not a directory: ${displayLogicalPath(ancestor)}`);
      }
      ancestor = logicalDirname(ancestor);
    }
    this.files.set(normalized, { content, mtimeMs: Date.now() });
  }

  async stat(filePath: string): Promise<FsEntry | null> {
    const normalized = normalizeLogicalPath(filePath);
    const file = this.files.get(normalized);
    if (file) {
      return {
        path: normalized,
        name: logicalBasename(normalized),
        type: "file",
        size: encoder.encode(file.content).length,
        mtimeMs: file.mtimeMs,
      };
    }
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    let found = normalized === "/";
    let newest = 0;
    if (!found) {
      for (const key of this.files.keys()) {
        if (key.startsWith(prefix)) {
          found = true;
          break;
        }
      }
    }
    if (!found) return null;
    for (const [key, value] of this.files) {
      if (key.startsWith(prefix)) newest = Math.max(newest, value.mtimeMs);
    }
    return {
      path: normalized,
      name: logicalBasename(normalized),
      type: "dir",
      size: 0,
      mtimeMs: newest,
    };
  }

  async readDir(dirPath: string): Promise<FsEntry[]> {
    const normalized = normalizeLogicalPath(dirPath);
    if (this.files.has(normalized)) {
      throw new Error(`Not a directory: ${displayLogicalPath(normalized)}`);
    }
    const prefix = normalized === "/" ? "/" : `${normalized}/`;
    const direct = new Map<string, FsEntry>();
    for (const [key, value] of this.files) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const childPath = `${prefix}${rest}`;
        direct.set(childPath, {
          path: childPath,
          name: rest,
          type: "file",
          size: encoder.encode(value.content).length,
          mtimeMs: value.mtimeMs,
        });
      } else {
        const dirName = rest.slice(0, slash);
        const childPath = `${prefix}${dirName}`;
        if (!direct.has(childPath)) {
          direct.set(childPath, {
            path: childPath,
            name: dirName,
            type: "dir",
            size: 0,
            mtimeMs: value.mtimeMs,
          });
        } else {
          const entry = direct.get(childPath)!;
          entry.mtimeMs = Math.max(entry.mtimeMs, value.mtimeMs);
        }
      }
    }
    return [...direct.values()].sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  async deleteFile(filePath: string): Promise<boolean> {
    const normalized = normalizeLogicalPath(filePath);
    return this.files.delete(normalized);
  }

  listAllFiles(): string[] {
    return [...this.files.keys()].sort();
  }

  snapshot(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of this.files) result[key] = value.content;
    return result;
  }

  loadSnapshot(data: Record<string, string>): void {
    this.files.clear();
    for (const [filePath, content] of Object.entries(data)) {
      if (typeof content !== "string") continue;
      try {
        const normalized = normalizeLogicalPath(filePath);
        this.files.set(normalized, { content, mtimeMs: Date.now() });
      } catch {
        // Ignore invalid persisted paths.
      }
    }
  }
}
