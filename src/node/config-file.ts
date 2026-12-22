import fs from "node:fs/promises";
import path from "node:path";
import { getConfigDir } from "./paths.ts";

export type Env = Record<string, string | undefined>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a raw JSON object config file; missing files return an empty object. */
export async function readRawConfig(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error(`Existing config ${filePath} must contain a JSON object.`);
    }
    return parsed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    if (error instanceof SyntaxError) {
      throw new Error(`Existing config ${filePath} is not valid JSON: ${error.message}`);
    }
    throw error;
  }
}

/** Write a raw JSON config file with owner-only permissions (0600 on POSIX). */
export async function writeRawConfig(
  filePath: string,
  config: Record<string, unknown>,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // Best effort on platforms without POSIX permissions.
  }
}

/** Resolve which config file a command should read or modify. */
export function resolveConfigTarget(options: {
  cwd: string;
  env: Env;
  configPath?: string;
  project?: boolean;
}): string {
  const cwd = path.resolve(options.cwd);
  if (options.configPath) return path.resolve(cwd, options.configPath);
  if (options.project) return path.join(cwd, "freecode.json");
  return path.join(getConfigDir(options.env), "config.json");
}
