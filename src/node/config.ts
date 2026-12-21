import fs from "node:fs/promises";
import path from "node:path";
import type { FreeCodeConfig } from "../core/config.ts";
import { mergeConfig } from "../core/config.ts";
import { getConfigDir, getDataDir } from "./paths.ts";

type Env = Record<string, string | undefined>;

export interface LoadedConfig {
  config: FreeCodeConfig;
  sources: string[];
  globalPath: string;
  projectPath?: string;
  configDir: string;
  dataDir: string;
}

function validateConfig(config: unknown, filePath: string): FreeCodeConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(`Config file ${filePath} must contain a JSON object`);
  }
  const record = config as Record<string, unknown>;
  if (record.model !== undefined && typeof record.model !== "string") {
    throw new Error(`Config file ${filePath}: "model" must be a string`);
  }
  if (record.provider !== undefined) {
    if (typeof record.provider !== "object" || record.provider === null || Array.isArray(record.provider)) {
      throw new Error(`Config file ${filePath}: "provider" must be an object`);
    }
  }
  if (record.permission !== undefined) {
    if (
      typeof record.permission !== "object" ||
      record.permission === null ||
      Array.isArray(record.permission)
    ) {
      throw new Error(`Config file ${filePath}: "permission" must be an object`);
    }
    for (const [key, value] of Object.entries(record.permission as Record<string, unknown>)) {
      if (value !== "ask" && value !== "allow" && value !== "deny") {
        throw new Error(
          `Config file ${filePath}: permission.${key} must be "ask", "allow", or "deny"`,
        );
      }
    }
  }
  if (record.instructions !== undefined) {
    if (
      !Array.isArray(record.instructions) ||
      !record.instructions.every((item) => typeof item === "string")
    ) {
      throw new Error(`Config file ${filePath}: "instructions" must be an array of strings`);
    }
  }
  if (record.autoApprove !== undefined && typeof record.autoApprove !== "boolean") {
    throw new Error(`Config file ${filePath}: "autoApprove" must be a boolean`);
  }
  return config as FreeCodeConfig;
}

async function readConfigFile(filePath: string): Promise<FreeCodeConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`Config file not found: ${filePath}`);
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Failed to parse JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validateConfig(parsed, filePath);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function findProjectConfig(cwd: string): Promise<string | undefined> {
  let current = path.resolve(cwd);
  while (true) {
    const candidate = path.join(current, "freecode.json");
    if (await fileExists(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function loadConfig(options: {
  cwd?: string;
  configPath?: string;
  env?: Env;
} = {}): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const configDir = getConfigDir(env);
  const dataDir = getDataDir(env);
  const globalPath = path.join(configDir, "config.json");
  const explicit = options.configPath ?? env.FREECODE_CONFIG;

  let config: FreeCodeConfig = {};
  const sources: string[] = [];
  let projectPath: string | undefined;

  if (explicit) {
    const resolved = path.resolve(cwd, explicit);
    config = await readConfigFile(resolved);
    sources.push(resolved);
    projectPath = resolved;
  } else {
    if (await fileExists(globalPath)) {
      config = mergeConfig(config, await readConfigFile(globalPath));
      sources.push(globalPath);
    }
    projectPath = await findProjectConfig(cwd);
    if (projectPath) {
      config = mergeConfig(config, await readConfigFile(projectPath));
      sources.push(projectPath);
    }
  }

  return {
    config,
    sources,
    globalPath,
    projectPath,
    configDir,
    dataDir,
  };
}
