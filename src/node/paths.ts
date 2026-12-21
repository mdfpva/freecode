import os from "node:os";
import path from "node:path";

type Env = Record<string, string | undefined>;

export function getHomeDir(env: Env = process.env): string {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function getConfigDir(env: Env = process.env): string {
  if (env.FREECODE_CONFIG_DIR) return path.resolve(env.FREECODE_CONFIG_DIR);
  const xdg = env.XDG_CONFIG_HOME || path.join(getHomeDir(env), ".config");
  return path.join(xdg, "freecode");
}

export function getDataDir(env: Env = process.env): string {
  if (env.FREECODE_DATA_DIR) return path.resolve(env.FREECODE_DATA_DIR);
  const xdg = env.XDG_DATA_HOME || path.join(getHomeDir(env), ".local", "share");
  return path.join(xdg, "freecode");
}

export function getSessionsDir(env: Env = process.env): string {
  return path.join(getDataDir(env), "sessions");
}
