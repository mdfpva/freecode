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

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((item) => typeof item === "string");
}

const PROVIDER_TYPES = new Set(["openai", "anthropic", "mock"]);

function validateProviderEntry(filePath: string, id: string, entry: unknown): void {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`Config file ${filePath}: provider.${id} must be an object`);
  }
  const provider = entry as Record<string, unknown>;
  if (
    provider.type !== undefined &&
    (typeof provider.type !== "string" || !PROVIDER_TYPES.has(provider.type))
  ) {
    throw new Error(
      `Config file ${filePath}: provider.${id}.type must be "openai", "anthropic", or "mock"`,
    );
  }
  for (const key of ["baseURL", "apiKey", "apiKeyEnv", "defaultModel"] as const) {
    if (provider[key] !== undefined && typeof provider[key] !== "string") {
      throw new Error(`Config file ${filePath}: provider.${id}.${key} must be a string`);
    }
  }
  if (
    provider.models !== undefined &&
    (!Array.isArray(provider.models) ||
      !provider.models.every((model) => typeof model === "string"))
  ) {
    throw new Error(`Config file ${filePath}: provider.${id}.models must be an array of strings`);
  }
  if (provider.headers !== undefined && !isStringRecord(provider.headers)) {
    throw new Error(
      `Config file ${filePath}: provider.${id}.headers must be an object of string values`,
    );
  }
  if (provider.enabled !== undefined && typeof provider.enabled !== "boolean") {
    throw new Error(`Config file ${filePath}: provider.${id}.enabled must be a boolean`);
  }
  if (provider.accounts !== undefined) {
    if (!Array.isArray(provider.accounts)) {
      throw new Error(`Config file ${filePath}: provider.${id}.accounts must be an array`);
    }
    provider.accounts.forEach((account, index) => {
      if (typeof account !== "object" || account === null || Array.isArray(account)) {
        throw new Error(
          `Config file ${filePath}: provider.${id}.accounts[${index}] must be an object`,
        );
      }
      const record = account as Record<string, unknown>;
      for (const key of ["label", "apiKey", "apiKeyEnv"] as const) {
        if (record[key] !== undefined && typeof record[key] !== "string") {
          throw new Error(
            `Config file ${filePath}: provider.${id}.accounts[${index}].${key} must be a string`,
          );
        }
      }
    });
  }
}

function validateMcpServer(filePath: string, name: string, entry: unknown): void {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`Config file ${filePath}: mcp.${name} must be an object`);
  }
  const server = entry as Record<string, unknown>;
  if (server.enabled !== undefined && typeof server.enabled !== "boolean") {
    throw new Error(`Config file ${filePath}: mcp.${name}.enabled must be a boolean`);
  }
  if (server.type !== undefined && server.type !== "local" && server.type !== "remote") {
    throw new Error(`Config file ${filePath}: mcp.${name}.type must be "local" or "remote"`);
  }
  if (server.type === undefined && server.command !== undefined && server.url !== undefined) {
    throw new Error(`Config file ${filePath}: mcp.${name} must set either "command" or "url", not both`);
  }
  const type = server.type ?? (server.url !== undefined ? "remote" : "local");
  if (type === "local") {
    const command = server.command;
    const validCommand =
      (typeof command === "string" && command.trim().length > 0) ||
      (Array.isArray(command) &&
        command.length > 0 &&
        command.every((part) => typeof part === "string" && part.length > 0));
    if (!validCommand) {
      throw new Error(
        `Config file ${filePath}: mcp.${name}.command must be a non-empty string or an array of strings`,
      );
    }
    if (
      server.args !== undefined &&
      (!Array.isArray(server.args) || !server.args.every((arg) => typeof arg === "string"))
    ) {
      throw new Error(`Config file ${filePath}: mcp.${name}.args must be an array of strings`);
    }
    if (server.env !== undefined && !isStringRecord(server.env)) {
      throw new Error(`Config file ${filePath}: mcp.${name}.env must be an object of string values`);
    }
  } else {
    if (typeof server.url !== "string" || server.url.trim().length === 0) {
      throw new Error(`Config file ${filePath}: mcp.${name}.url must be a non-empty string`);
    }
    if (server.headers !== undefined && !isStringRecord(server.headers)) {
      throw new Error(`Config file ${filePath}: mcp.${name}.headers must be an object of string values`);
    }
  }
}

function validateConfig(config: unknown, filePath: string): FreeCodeConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(`Config file ${filePath} must contain a JSON object`);
  }
  const record = config as Record<string, unknown>;
  if (record.model !== undefined && typeof record.model !== "string") {
    throw new Error(`Config file ${filePath}: "model" must be a string`);
  }
  if (record.smallModel !== undefined && typeof record.smallModel !== "string") {
    throw new Error(`Config file ${filePath}: "smallModel" must be a string`);
  }
  if (record.provider !== undefined) {
    if (typeof record.provider !== "object" || record.provider === null || Array.isArray(record.provider)) {
      throw new Error(`Config file ${filePath}: "provider" must be an object`);
    }
    for (const [id, entry] of Object.entries(record.provider as Record<string, unknown>)) {
      validateProviderEntry(filePath, id, entry);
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
  if (record.mcp !== undefined) {
    if (typeof record.mcp !== "object" || record.mcp === null || Array.isArray(record.mcp)) {
      throw new Error(`Config file ${filePath}: "mcp" must be an object`);
    }
    for (const [name, entry] of Object.entries(record.mcp as Record<string, unknown>)) {
      validateMcpServer(filePath, name, entry);
    }
  }
  if (record.autoApprove !== undefined && typeof record.autoApprove !== "boolean") {
    throw new Error(`Config file ${filePath}: "autoApprove" must be a boolean`);
  }
  if (record.agent !== undefined) {
    if (typeof record.agent !== "object" || record.agent === null || Array.isArray(record.agent)) {
      throw new Error(`Config file ${filePath}: "agent" must be an object`);
    }
    const agent = record.agent as Record<string, unknown>;
    for (const key of ["maxSteps", "maxTokens", "compactKeepTokens"] as const) {
      if (agent[key] !== undefined) {
        const value = agent[key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
          throw new Error(`Config file ${filePath}: agent.${key} must be a positive integer`);
        }
      }
    }
    if (agent.compactThreshold !== undefined) {
      const value = agent.compactThreshold;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(
          `Config file ${filePath}: agent.compactThreshold must be a non-negative integer`,
        );
      }
    }
    if (agent.systemPrompt !== undefined && typeof agent.systemPrompt !== "string") {
      throw new Error(`Config file ${filePath}: agent.systemPrompt must be a string`);
    }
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
