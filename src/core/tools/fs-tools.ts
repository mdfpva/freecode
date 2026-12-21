import type { Tool, ToolDefinition } from "../types.ts";
import {
  displayLogicalPath,
  logicalBasename,
  normalizeLogicalPath,
} from "../path.ts";
import { globMatch } from "../glob.ts";
import { throwIfAborted } from "../abort.ts";
import type { WorkspaceFs } from "./fs-types.ts";
import { walkFiles } from "./walk.ts";
import {
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireString,
} from "./args.ts";

function formatReadOutput(
  content: string,
  requestedPath: string,
  offset: number,
  limit: number,
): string {
  if (content.length === 0) return "(empty file)";
  const allLines = content.endsWith("\n")
    ? content.slice(0, -1).split("\n")
    : content.split("\n");
  const total = allLines.length;
  if (offset > total) {
    return `(file has ${total} line${total === 1 ? "" : "s"}; offset ${offset} is past the end)`;
  }
  const startIndex = offset - 1;
  const endIndex = Math.min(total, startIndex + limit);
  const width = String(endIndex).length;
  const output: string[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    output.push(`${String(i + 1).padStart(width, " ")}| ${allLines[i]}`);
  }
  if (endIndex < total) {
    output.push(
      `... (${total - endIndex} more line${total - endIndex === 1 ? "" : "s"}; pass offset=${endIndex + 1} to continue)`,
    );
  }
  void requestedPath;
  return output.join("\n");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count++;
    index = found + needle.length;
  }
  return count;
}

export function createFsTools(fs: WorkspaceFs): Tool[] {
  const readTool: Tool = {
    definition: {
      name: "read",
      description:
        "Read a UTF-8 text file from the workspace. Returns numbered lines. Use offset (1-based) and limit to read large files in chunks.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          offset: { type: "integer", description: "First 1-based line number to return (default 1)." },
          limit: { type: "integer", description: "Maximum number of lines to return (default 2000, max 5000)." },
        },
        required: ["path"],
      },
    },
    permission: "read",
    summarize: (args) => String(args.path ?? ""),
    async execute(args, context) {
      const rawPath = normalizeLogicalPath(requireString(args, "path"));
      const offsetRaw = optionalNumber(args, "offset") ?? 1;
      const limitRaw = optionalNumber(args, "limit") ?? 2000;
      if (!Number.isInteger(offsetRaw) || offsetRaw < 1) {
        throw new Error('Argument "offset" must be a positive integer');
      }
      if (!Number.isInteger(limitRaw) || limitRaw < 1) {
        throw new Error('Argument "limit" must be a positive integer');
      }
      const limit = Math.min(limitRaw, 5000);
      throwIfAborted(context.signal);
      const content = await fs.readFile(rawPath);
      if (content.includes("\u0000")) {
        throw new Error(`Cannot read binary file: ${displayLogicalPath(rawPath)}`);
      }
      return {
        output: formatReadOutput(content, displayLogicalPath(rawPath), offsetRaw, limit),
      };
    },
  };

  const writeTool: Tool = {
    definition: {
      name: "write",
      description:
        "Create or overwrite a file in the workspace with the given content. Parent directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          content: { type: "string", description: "Full file content to write." },
        },
        required: ["path", "content"],
      },
    },
    permission: "edit",
    summarize: (args) => String(args.path ?? ""),
    async execute(args, context) {
      const target = normalizeLogicalPath(requireString(args, "path"));
      const content = requireString(args, "content");
      throwIfAborted(context.signal);
      await fs.writeFile(target, content);
      const bytes = new TextEncoder().encode(content).length;
      return {
        output: `Wrote ${bytes} byte${bytes === 1 ? "" : "s"} to ${displayLogicalPath(target)}`,
      };
    },
  };

  const editTool: Tool = {
    definition: {
      name: "edit",
      description:
        "Replace an exact text fragment in an existing workspace file. oldString must occur exactly once unless replaceAll is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          oldString: { type: "string", description: "Exact existing text to replace." },
          newString: { type: "string", description: "Replacement text." },
          replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring uniqueness." },
        },
        required: ["path", "oldString", "newString"],
      },
    },
    permission: "edit",
    summarize: (args) => String(args.path ?? ""),
    async execute(args, context) {
      const target = normalizeLogicalPath(requireString(args, "path"));
      const oldString = requireString(args, "oldString");
      const newString = requireString(args, "newString");
      const replaceAll = optionalBoolean(args, "replaceAll") ?? false;
      if (oldString.length === 0) throw new Error('Argument "oldString" must not be empty');
      throwIfAborted(context.signal);
      const content = await fs.readFile(target);
      const count = countOccurrences(content, oldString);
      if (count === 0) {
        throw new Error(`oldString not found in ${displayLogicalPath(target)}`);
      }
      if (count > 1 && !replaceAll) {
        throw new Error(
          `oldString occurs ${count} times in ${displayLogicalPath(target)}; provide more context or set replaceAll=true`,
        );
      }
      const updated = replaceAll
        ? content.split(oldString).join(newString)
        : content.slice(0, content.indexOf(oldString)) +
          newString +
          content.slice(content.indexOf(oldString) + oldString.length);
      await fs.writeFile(target, updated);
      return {
        output: `Edited ${displayLogicalPath(target)} (${count} replacement${count === 1 ? "" : "s"})`,
      };
    },
  };

  const globTool: Tool = {
    definition: {
      name: "glob",
      description:
        "Find files matching a glob pattern (*, **, ?, [abc], {a,b}). Skips .git and node_modules. Returns workspace-relative paths.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern, for example \"src/**/*.ts\"." },
          path: { type: "string", description: "Optional directory to search under (default workspace root)." },
          limit: { type: "integer", description: "Maximum number of matching files to return (default 200, max 1000)." },
        },
        required: ["pattern"],
      },
    },
    permission: "read",
    summarize: (args) => String(args.pattern ?? ""),
    async execute(args, context) {
      const pattern = requireString(args, "pattern");
      const rawPath = optionalString(args, "path") ?? "/";
      const limitRaw = optionalNumber(args, "limit") ?? 200;
      if (!Number.isInteger(limitRaw) || limitRaw < 1) {
        throw new Error('Argument "limit" must be a positive integer');
      }
      const limit = Math.min(limitRaw, 1000);
      const root = normalizeLogicalPath(rawPath);
      const stat = await fs.stat(root);
      if (!stat) throw new Error(`Path not found: ${displayLogicalPath(root)}`);
      throwIfAborted(context.signal);
      const matches: string[] = [];
      if (stat.type === "file") {
        const display = displayLogicalPath(stat.path);
        if (globMatch(pattern, display) || globMatch(pattern, logicalBasename(display))) {
          matches.push(display);
        }
      } else {
        for await (const entry of walkFiles(fs, root)) {
          throwIfAborted(context.signal);
          const display = displayLogicalPath(entry.path);
          const relativeToRoot =
            root === "/" ? display : display.slice(displayLogicalPath(root).length + 1);
          if (globMatch(pattern, display) || globMatch(pattern, relativeToRoot)) {
            matches.push(display);
          }
        }
      }
      matches.sort((a, b) => a.localeCompare(b));
      if (matches.length === 0) return { output: "No files matched." };
      const sliced = matches.slice(0, limit);
      if (matches.length > limit) {
        sliced.push(`... (${matches.length - limit} more matches not shown)`);
      }
      return { output: sliced.join("\n") };
    },
  };

  const grepTool: Tool = {
    definition: {
      name: "grep",
      description:
        "Search text files in the workspace with a regular expression. Skips .git, node_modules, and binary files. Returns path:line: text.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search for." },
          path: { type: "string", description: "Optional directory to search under (default workspace root)." },
          include: { type: "string", description: "Optional glob filter for file paths, for example \"**/*.ts\"." },
          literal: { type: "boolean", description: "Treat pattern as literal text instead of regex." },
          ignoreCase: { type: "boolean", description: "Case-insensitive search." },
          maxResults: { type: "integer", description: "Maximum matching lines to return (default 100, max 1000)." },
        },
        required: ["pattern"],
      },
    },
    permission: "read",
    summarize: (args) => String(args.pattern ?? ""),
    async execute(args, context) {
      const pattern = requireString(args, "pattern");
      if (pattern.length === 0) throw new Error('Argument "pattern" must not be empty');
      const rawPath = optionalString(args, "path") ?? "/";
      const include = optionalString(args, "include");
      const includeMatchesBasename = include !== undefined && !include.replace(/\\/g, "/").includes("/");
      const includeAllows = (display: string): boolean => {
        if (include === undefined) return true;
        if (globMatch(include, display)) return true;
        // Basename-only patterns such as "*.ts" apply at any depth; path patterns like "**/*.ts"
        // match against the full workspace-relative path so hidden directories stay excluded.
        return includeMatchesBasename && globMatch(include, logicalBasename(display));
      };
      const literal = optionalBoolean(args, "literal") ?? false;
      const ignoreCase = optionalBoolean(args, "ignoreCase") ?? false;
      const maxRaw = optionalNumber(args, "maxResults") ?? 100;
      if (!Number.isInteger(maxRaw) || maxRaw < 1) {
        throw new Error('Argument "maxResults" must be a positive integer');
      }
      const maxResults = Math.min(maxRaw, 1000);
      const root = normalizeLogicalPath(rawPath);
      const stat = await fs.stat(root);
      if (!stat) throw new Error(`Path not found: ${displayLogicalPath(root)}`);
      let regex: RegExp;
      try {
        const source = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
        regex = new RegExp(source, ignoreCase ? "i" : "");
      } catch (error) {
        throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
      }
      throwIfAborted(context.signal);
      const matches: string[] = [];
      let truncated = false;

      async function scanFile(filePath: string, display: string, size: number): Promise<void> {
        if (size > 2_000_000) return;
        let content: string;
        try {
          content = await fs.readFile(filePath);
        } catch {
          return;
        }
        if (content.includes("\u0000")) return;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i]!)) {
            if (matches.length >= maxResults) {
              truncated = true;
              return;
            }
            const text = lines[i]!.length > 500 ? `${lines[i]!.slice(0, 500)}...` : lines[i]!;
            matches.push(`${display}:${i + 1}: ${text}`);
          }
        }
      }

      if (stat.type === "file") {
        const display = displayLogicalPath(stat.path);
        if (includeAllows(display)) await scanFile(stat.path, display, stat.size);
      } else {
        for await (const entry of walkFiles(fs, root)) {
          throwIfAborted(context.signal);
          if (truncated) break;
          const display = displayLogicalPath(entry.path);
          if (!includeAllows(display)) continue;
          await scanFile(entry.path, display, entry.size);
        }
      }
      if (matches.length === 0) return { output: "No matches found." };
      if (truncated) matches.push(`... (stopped at ${maxResults} matches)`);
      return { output: matches.join("\n") };
    },
  };

  return [readTool, writeTool, editTool, globTool, grepTool];
}
