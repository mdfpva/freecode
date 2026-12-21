import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "../../core/types.ts";
import { normalizeLogicalPath } from "../../core/path.ts";
import { optionalNumber, optionalString, requireString } from "../../core/tools/args.ts";

export interface BashToolOptions {
  rootDir: string;
  defaultTimeoutMs?: number;
  maxOutputChars?: number;
  shell?: string;
}

function resolveUnixShell(override?: string): string {
  const candidates = [
    override,
    process.env.FREECODE_SHELL,
    "/bin/bash",
    process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "bash") : undefined,
    "/usr/bin/bash",
    // Android (Termux without a bash shim, or embedded Linux environments).
    "/system/bin/sh",
    "/bin/sh",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 40);
  return `${text.slice(0, head)}\n... [output truncated] ...\n${text.slice(text.length - tail)}`;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

export function createBashTool(options: BashToolOptions): Tool {
  const rootDir = path.resolve(options.rootDir);
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  const maxOutputChars = options.maxOutputChars ?? 30_000;

  return {
    definition: {
      name: "bash",
      description:
        "Run a shell command in the workspace (bash/sh on Unix, cmd on Windows). Use for builds, tests, git, and commands not covered by dedicated tools. Returns combined output and exit status.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
          workdir: { type: "string", description: "Optional workspace-relative directory to run in." },
          timeout: {
            type: "integer",
            description: "Timeout in milliseconds (default 120000, max 600000).",
          },
        },
        required: ["command"],
      },
    },
    permission: "bash",
    summarize: (args) => {
      const command = String(args.command ?? "");
      return command.length > 100 ? `${command.slice(0, 97)}...` : command;
    },
    async execute(args, context) {
      const command = requireString(args, "command");
      const timeoutRaw = optionalNumber(args, "timeout") ?? defaultTimeoutMs;
      if (!Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
        throw new Error('Argument "timeout" must be a positive number of milliseconds');
      }
      const timeout = Math.min(Math.max(Math.floor(timeoutRaw), 100), 600_000);
      const workdirRaw = optionalString(args, "workdir");
      let cwd = rootDir;
      if (workdirRaw && workdirRaw !== "." && workdirRaw !== "./") {
        const logical = normalizeLogicalPath(workdirRaw);
        const relative = logical === "/" ? "" : logical.slice(1);
        const resolved = path.resolve(rootDir, ...relative.split("/").filter(Boolean));
        const rel = path.relative(rootDir, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`workdir escapes workspace root: ${workdirRaw}`);
        }
        const stat = await fs.stat(resolved).catch(() => null);
        if (!stat || !stat.isDirectory()) {
          throw new Error(`workdir is not a directory: ${workdirRaw}`);
        }
        cwd = resolved;
      }

      if (context.signal?.aborted) {
        return { output: "Command aborted", isError: true };
      }

      return await new Promise((resolve) => {
        const isWindows = process.platform === "win32";
        let shellArgs: string[];
        let shellCommand: string;
        if (isWindows) {
          shellCommand = command;
          shellArgs = [];
        } else {
          const shell = resolveUnixShell(options.shell);
          shellCommand = shell;
          shellArgs = ["-c", command];
        }

        let child: ChildProcess;
        try {
          child = spawn(shellCommand, shellArgs, {
            cwd,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: isWindows,
            shell: isWindows,
            detached: !isWindows,
          });
        } catch (error) {
          resolve({
            output: `Failed to start shell: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
          });
          return;
        }

        let stdout = "";
        let stderr = "";
        let totalChars = 0;
        const maxCaptured = Math.max(maxOutputChars * 4, 100_000);
        let settled = false;
        let timedOut = false;
        let aborted = false;

        const append = (target: "stdout" | "stderr", chunk: string): void => {
          if (totalChars >= maxCaptured) return;
          const remaining = maxCaptured - totalChars;
          const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
          totalChars += slice.length;
          if (target === "stdout") stdout += slice;
          else stderr += slice;
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeout);

        const onAbort = (): void => {
          aborted = true;
          killProcessTree(child);
        };
        if (context.signal) {
          if (context.signal.aborted) {
            aborted = true;
            killProcessTree(child);
          } else {
            context.signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        const cleanup = (): void => {
          clearTimeout(timer);
          context.signal?.removeEventListener("abort", onAbort);
        };

        const finish = (code: number | null, signalName: NodeJS.Signals | null): void => {
          if (settled) return;
          settled = true;
          cleanup();
          let combined = "";
          if (stdout.length > 0) combined += stdout;
          if (stderr.length > 0) {
            if (combined.length > 0 && !combined.endsWith("\n")) combined += "\n";
            combined += `[stderr]\n${stderr}`;
          }
          if (aborted) {
            combined = combined.trimEnd();
            combined += `${combined ? "\n" : ""}Command aborted`;
            resolve({ output: truncateMiddle(combined, maxOutputChars), isError: true });
            return;
          }
          if (timedOut) {
            combined = combined.trimEnd();
            combined += `${combined ? "\n" : ""}Command timed out after ${timeout}ms`;
            resolve({ output: truncateMiddle(combined, maxOutputChars), isError: true });
            return;
          }
          const isError = code !== 0;
          if (code !== 0 && code !== null) {
            combined = combined.trimEnd();
            combined += `${combined ? "\n" : ""}[exit code: ${code}]`;
          } else if (signalName) {
            combined = combined.trimEnd();
            combined += `${combined ? "\n" : ""}[terminated by signal ${signalName}]`;
          }
          if (combined.trim().length === 0) combined = "(no output)";
          resolve({ output: truncateMiddle(combined, maxOutputChars), isError });
        };

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => append("stdout", chunk));
        child.stderr?.on("data", (chunk: string) => append("stderr", chunk));
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ output: `Failed to start shell: ${error.message}`, isError: true });
        });
        child.on("close", (code, signalName) => finish(code, signalName));
      });
    },
  };
}
