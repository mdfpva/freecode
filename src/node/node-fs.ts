import fs from "node:fs/promises";
import path from "node:path";
import type { FsEntry, WorkspaceFs } from "../core/tools/fs-types.ts";
import { displayLogicalPath, logicalBasename, normalizeLogicalPath } from "../core/path.ts";

function mapError(error: unknown, logicalPath: string): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  const display = displayLogicalPath(logicalPath);
  if (code === "ENOENT") return new Error(`File not found: ${display}`);
  if (code === "EISDIR") return new Error(`Not a file: ${display}`);
  if (code === "ENOTDIR") return new Error(`Not a directory: ${display}`);
  if (code === "EACCES" || code === "EPERM") return new Error(`Permission denied: ${display}`);
  return error instanceof Error ? error : new Error(String(error));
}

export class NodeWorkspaceFs implements WorkspaceFs {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  resolve(logicalPath: string): string {
    const normalized = normalizeLogicalPath(logicalPath);
    const relative = normalized === "/" ? "" : normalized.slice(1);
    const segments = relative.split("/").filter((segment) => segment.length > 0);
    const resolved = path.resolve(this.root, ...segments);
    const rel = path.relative(this.root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace root: ${logicalPath}`);
    }
    return resolved;
  }

  async readFile(logicalPath: string): Promise<string> {
    const normalized = normalizeLogicalPath(logicalPath);
    const real = this.resolve(normalized);
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(real);
    } catch (error) {
      throw mapError(error, normalized);
    }
    if (buffer.subarray(0, 8000).includes(0)) {
      throw new Error(`Cannot read binary file: ${displayLogicalPath(normalized)}`);
    }
    return buffer.toString("utf8");
  }

  async writeFile(logicalPath: string, content: string): Promise<void> {
    const normalized = normalizeLogicalPath(logicalPath);
    if (normalized === "/") throw new Error("Cannot write to workspace root");
    const real = this.resolve(normalized);
    try {
      await fs.mkdir(path.dirname(real), { recursive: true });
      await fs.writeFile(real, content, "utf8");
    } catch (error) {
      throw mapError(error, normalized);
    }
  }

  async stat(logicalPath: string): Promise<FsEntry | null> {
    const normalized = normalizeLogicalPath(logicalPath);
    const real = this.resolve(normalized);
    let stats;
    try {
      stats = await fs.lstat(real);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw mapError(error, normalized);
    }
    const isSymlink = stats.isSymbolicLink();
    const type = stats.isDirectory() ? "dir" : "file";
    const entry: FsEntry = {
      path: normalized,
      name: logicalBasename(normalized),
      type,
      size: type === "file" ? stats.size : 0,
      mtimeMs: stats.mtimeMs,
    };
    if (isSymlink) entry.symlink = true;
    return entry;
  }

  async readDir(logicalPath: string): Promise<FsEntry[]> {
    const normalized = normalizeLogicalPath(logicalPath);
    const real = this.resolve(normalized);
    let dirents;
    try {
      dirents = await fs.readdir(real, { withFileTypes: true });
    } catch (error) {
      throw mapError(error, normalized);
    }
    const entries: FsEntry[] = [];
    for (const dirent of dirents) {
      const childLogical = normalized === "/" ? `/${dirent.name}` : `${normalized}/${dirent.name}`;
      const childReal = path.join(real, dirent.name);
      let stats;
      try {
        stats = await fs.lstat(childReal);
      } catch {
        continue;
      }
      const isSymlink = stats.isSymbolicLink();
      const type = dirent.isDirectory() ? "dir" : "file";
      const entry: FsEntry = {
        path: childLogical,
        name: dirent.name,
        type,
        size: type === "file" ? stats.size : 0,
        mtimeMs: stats.mtimeMs,
      };
      if (isSymlink) entry.symlink = true;
      entries.push(entry);
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return entries;
  }
}
