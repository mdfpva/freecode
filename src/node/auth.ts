import crypto from "node:crypto";
import http from "node:http";
import process from "node:process";
import readline from "node:readline";
import { spawn } from "node:child_process";
import type { FreeCodeConfig } from "../core/config.ts";
import { maskSecret } from "../core/accounts.ts";
import { getPreset, PROVIDER_PRESETS } from "../core/models.ts";
import {
  OPENROUTER_AUTH_URL,
  OPENROUTER_KEY_EXCHANGE_URL,
  buildOpenRouterAuthUrl,
  exchangeOpenRouterCode,
  extractOAuthCode,
  generatePkce,
} from "../core/oauth.ts";
import { loadConfig } from "./config.ts";
import { resolveProviderConfig } from "../core/config.ts";
import { isRecord, readRawConfig, resolveConfigTarget, writeRawConfig } from "./config-file.ts";
import type { Env } from "./config-file.ts";

const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
const SUPPORTED_LOGIN_PROVIDERS = new Set(["openrouter"]);

export interface ObtainOpenRouterKeyOptions {
  env?: Env;
  /** Label suggested to OpenRouter for the created key. */
  keyLabel?: string;
  /** Optional credit limit in USD to prefill on OpenRouter. */
  limit?: number;
  /** Headless flow: omit callback_url, print the URL, and read a pasted code/redirect URL. */
  manual?: boolean;
  /** Loopback flow without launching a browser automatically. */
  noBrowser?: boolean;
  timeoutMs?: number;
  authUrl?: string;
  exchangeUrl?: string;
  openUrl?: (url: string) => Promise<boolean> | boolean;
  /** Custom manual prompt; receives the authorization URL and should resolve to a code or redirect URL. */
  promptForCode?: (authUrl: string) => Promise<string>;
  log?: (message: string) => void;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  signal?: AbortSignal;
}

export interface ObtainedKey {
  key: string;
  authUrl: string;
  mode: "loopback" | "manual";
}

function oauthAuthUrl(env: Env, override?: string): string {
  return (
    override?.trim() ||
    env.FREECODE_OAUTH_AUTHORIZE_URL?.trim() ||
    OPENROUTER_AUTH_URL
  );
}

function oauthExchangeUrl(env: Env, override?: string): string {
  return (
    override?.trim() ||
    env.FREECODE_OAUTH_EXCHANGE_URL?.trim() ||
    OPENROUTER_KEY_EXCHANGE_URL
  );
}

/** Open a URL with the platform browser. Resolves false when no opener could be spawned. */
export function openUrlInBrowser(url: string): Promise<boolean> {
  const configuredBrowser = process.env.BROWSER?.trim();
  const launchers: Array<{ command: string; args: string[] }> = configuredBrowser
    ? [{ command: configuredBrowser, args: [url] }]
    : process.platform === "darwin"
      ? [{ command: "open", args: [url] }]
      : process.platform === "win32"
        ? [{ command: "cmd", args: ["/c", "start", "", url] }]
        : process.env.PREFIX
          ? [
              { command: "termux-open-url", args: [url] },
              { command: "xdg-open", args: [url] },
            ]
          : [{ command: "xdg-open", args: [url] }];

  return new Promise((resolve) => {
    const tryLauncher = (index: number): void => {
      const launcher = launchers[index];
      if (!launcher) {
        resolve(false);
        return;
      }
      let settled = false;
      try {
        const child = spawn(launcher.command, launcher.args, { detached: true, stdio: "ignore" });
        child.once("error", () => {
          if (settled) return;
          settled = true;
          tryLauncher(index + 1);
        });
        child.once("spawn", () => {
          if (settled) return;
          settled = true;
          child.unref();
          resolve(true);
        });
      } catch {
        tryLauncher(index + 1);
      }
    };
    tryLauncher(0);
  });
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

async function readManualCode(options: ObtainOpenRouterKeyOptions, authUrl: string): Promise<string> {
  if (options.promptForCode) {
    return await options.promptForCode(authUrl);
  }
  const output = options.output ?? process.stdout;
  output.write(`Open this URL in your browser to sign in to OpenRouter:\n\n${authUrl}\n\n`);
  const input = options.input ?? process.stdin;
  output.write("Paste the authorization code (or the full redirect URL): ");
  const rl = readline.createInterface({
    input,
    output,
    terminal: false,
  });
  try {
    const lines = rl[Symbol.asyncIterator]();
    const result = await lines.next();
    if (result.done || !result.value.trim()) {
      throw new Error("No authorization code received.");
    }
    return result.value.trim();
  } finally {
    rl.close();
  }
}

interface CallbackResult {
  code?: string;
  error?: string;
}

function htmlPage(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1>${title}</h1><p>${message}</p></body></html>`;
}

async function waitForLoopbackCode(options: {
  authUrl: (callbackUrl: string, state: string) => string;
  timeoutMs: number;
  openUrl: (url: string) => Promise<boolean>;
  noBrowser: boolean;
  log: (message: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const state = randomState();
  let settle: ((result: CallbackResult) => void) | undefined;
  const resultPromise = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Not found");
      return;
    }
    const returnedState = url.searchParams.get("state") ?? "";
    if (returnedState !== state) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Invalid OAuth state. Please retry the sign-in from FreeCode.");
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      const description = url.searchParams.get("error_description");
      const message = `${error}${description ? ` (${description})` : ""}`;
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(htmlPage("OpenRouter sign-in failed", "You can close this window and return to FreeCode."));
      settle?.({ error: message });
      return;
    }
    const code = url.searchParams.get("code")?.trim();
    if (!code) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(htmlPage("OpenRouter sign-in failed", "No authorization code was returned."));
      settle?.({ error: "No authorization code was returned." });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    res.end(
      htmlPage(
        "Signed in to OpenRouter",
        "FreeCode received your authorization. You can close this window and return to FreeCode.",
      ),
    );
    settle?.({ code });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not start the local OpenRouter sign-in callback listener.");
  }
  const callbackUrl = `http://127.0.0.1:${address.port}/callback`;
  const url = options.authUrl(callbackUrl, state);
  options.log(`Open this URL in your browser to sign in to OpenRouter:\n  ${url}`);
  if (!options.noBrowser) {
    const opened = await options.openUrl(url);
    if (!opened) {
      options.log("Could not open a browser automatically; open the URL above manually.");
    }
  }

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const timeout = new Promise<CallbackResult>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`OpenRouter sign-in timed out after ${Math.round(options.timeoutMs / 1000)}s. Try again or use --manual.`)),
        options.timeoutMs,
      );
      onAbort = () => reject(new Error("OpenRouter sign-in aborted."));
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([resultPromise, timeout]);
    if (result.error) {
      throw new Error(`OpenRouter authorization failed: ${result.error}`);
    }
    if (!result.code) throw new Error("No authorization code was returned.");
    return result.code;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections?.();
  }
}

/**
 * Run OpenRouter's PKCE sign-in and return a key created on the user's account.
 * Uses a local loopback callback with browser launch, or manual copy/paste when `manual` is set.
 */
export async function obtainOpenRouterKey(
  options: ObtainOpenRouterKeyOptions = {},
): Promise<ObtainedKey> {
  if (options.signal?.aborted) throw new Error("OpenRouter sign-in aborted.");
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  const authBase = oauthAuthUrl(env, options.authUrl);
  const exchangeUrl = oauthExchangeUrl(env, options.exchangeUrl);
  const { verifier, challenge } = await generatePkce();

  if (options.manual) {
    const authUrl = buildOpenRouterAuthUrl({
      codeChallenge: challenge,
      keyLabel: options.keyLabel,
      limit: options.limit,
      authUrl: authBase,
    });
    const typed = await readManualCode(options, authUrl);
    const code = extractOAuthCode(typed);
    const key = await exchangeOpenRouterCode({
      code,
      codeVerifier: verifier,
      endpoint: exchangeUrl,
      signal: options.signal,
    });
    return { key, authUrl, mode: "manual" };
  }

  let authUrl = authBase;
  const code = await waitForLoopbackCode({
    authUrl: (callbackUrl, state) => {
      authUrl = buildOpenRouterAuthUrl({
        callbackUrl,
        state,
        codeChallenge: challenge,
        keyLabel: options.keyLabel,
        limit: options.limit,
        authUrl: authBase,
      });
      return authUrl;
    },
    timeoutMs: options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    openUrl: async (url) => await (options.openUrl ?? openUrlInBrowser)(url),
    noBrowser: options.noBrowser === true,
    log,
    signal: options.signal,
  });
  const key = await exchangeOpenRouterCode({
    code,
    codeVerifier: verifier,
    endpoint: exchangeUrl,
    signal: options.signal,
  });
  return { key, authUrl, mode: "loopback" };
}

export interface ProviderAccountSummary {
  index: number;
  label?: string;
  source: string;
  apiKeyEnv?: string;
  maskedKey: string;
}

export interface ProviderAccountsListing {
  id: string;
  type: string;
  accounts: ProviderAccountSummary[];
}

export interface LoginOpenRouterOptions extends ObtainOpenRouterKeyOptions {
  cwd: string;
  configPath?: string;
  project?: boolean;
  /** Label stored with the account in the config file. */
  label?: string;
}

export interface LoginResult {
  configPath: string;
  providerId: string;
  label?: string;
  maskedKey: string;
  savedAs: "primary" | "account";
  accountCount: number;
  mode: "loopback" | "manual";
}

function normalizeProviderId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) throw new Error("Provider ID is required.");
  return getPreset(trimmed)?.id ?? trimmed;
}

function findProviderEntryKey(
  providers: Record<string, unknown>,
  providerId: string,
): string | undefined {
  const lower = providerId.toLowerCase();
  return Object.keys(providers).find((key) => key.toLowerCase() === lower);
}

function ensureProviderEntry(
  config: Record<string, unknown>,
  providerId: string,
): { providers: Record<string, unknown>; entryKey: string; entry: Record<string, unknown> } {
  const providers = isRecord(config.provider) ? { ...config.provider } : {};
  const existingKey = findProviderEntryKey(providers, providerId);
  const entryKey = existingKey ?? providerId;
  const existing = providers[entryKey];
  if (existingKey !== undefined && !isRecord(existing)) {
    throw new Error(`provider.${entryKey} in the config file must be an object.`);
  }
  const entry: Record<string, unknown> = existingKey ? { ...(existing as Record<string, unknown>) } : {};
  config.provider = providers;
  providers[entryKey] = entry;
  return { providers, entryKey, entry };
}

export interface AddProviderAccountOptions {
  cwd: string;
  env: Env;
  configPath?: string;
  project?: boolean;
  providerId: string;
  apiKey?: string;
  apiKeyEnv?: string;
  label?: string;
  /** Optional provider metadata when creating a new custom entry. */
  baseURL?: string;
  type?: "openai" | "anthropic" | "mock";
}

export interface AddAccountResult {
  configPath: string;
  providerId: string;
  label?: string;
  maskedKey?: string;
  apiKeyEnv?: string;
  savedAs: "primary" | "account";
  accountCount: number;
}

function storedCredentialCount(entry: Record<string, unknown>): number {
  let count = entry.apiKey !== undefined || entry.apiKeyEnv !== undefined ? 1 : 0;
  if (Array.isArray(entry.accounts)) count += entry.accounts.length;
  return count;
}

function entryHasStoredCredential(
  entry: Record<string, unknown>,
  apiKey: string | undefined,
  apiKeyEnv: string | undefined,
): boolean {
  if (apiKey) {
    if (entry.apiKey === apiKey) return true;
    if (Array.isArray(entry.accounts)) {
      for (const account of entry.accounts) {
        if (isRecord(account) && account.apiKey === apiKey) return true;
      }
    }
  }
  if (apiKeyEnv) {
    if (entry.apiKeyEnv === apiKeyEnv) return true;
    if (Array.isArray(entry.accounts)) {
      for (const account of entry.accounts) {
        if (isRecord(account) && account.apiKeyEnv === apiKeyEnv) return true;
      }
    }
  }
  return false;
}

/** Add (or store) another key for a provider in the config file. */
export async function addProviderAccount(
  options: AddProviderAccountOptions,
): Promise<AddAccountResult> {
  const env = options.env;
  const configPath = resolveConfigTarget(options);
  const rawProviderId = options.providerId.trim();
  if (!rawProviderId) throw new Error("Provider ID is required.");
  const providerId = normalizeProviderId(rawProviderId);
  const apiKey = options.apiKey?.trim() || undefined;
  const apiKeyEnv = options.apiKeyEnv?.trim() || undefined;
  if (!apiKey && !apiKeyEnv) {
    throw new Error(
      `Provide an API key with --api-key <key> or an environment variable name with --api-key-env <VAR>.`,
    );
  }
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error(`--api-key-env must be a valid environment variable name (got "${apiKeyEnv}").`);
  }
  const label = options.label?.trim() || undefined;
  const raw = await readRawConfig(configPath);
  const { entry } = ensureProviderEntry(raw, providerId);
  const preset = getPreset(providerId);

  if (!preset && !entry.type && !options.type) {
    throw new Error(
      `Unknown provider "${providerId}". Pass --type openai|anthropic (and --base-url) or define provider.${providerId} in freecode.json.`,
    );
  }
  if (!preset && !entry.baseURL && !options.baseURL) {
    throw new Error(`Custom provider "${providerId}" requires --base-url.`);
  }
  if (options.type) entry.type = options.type;
  if (options.baseURL?.trim()) entry.baseURL = options.baseURL.trim();
  if (preset && !entry.type && !options.baseURL && options.type) {
    entry.type = options.type;
  }

  if (entryHasStoredCredential(entry, apiKey, apiKeyEnv)) {
    throw new Error(
      apiKey
        ? `This API key is already configured for provider "${providerId}".`
        : `Environment variable ${apiKeyEnv} is already configured for provider "${providerId}".`,
    );
  }

  const useAccountSlot = storedCredentialCount(entry) > 0 || Boolean(label);
  if (!useAccountSlot) {
    if (apiKey) entry.apiKey = apiKey;
    if (apiKeyEnv) entry.apiKeyEnv = apiKeyEnv;
  } else {
    const accounts = Array.isArray(entry.accounts) ? [...entry.accounts] : [];
    const account: Record<string, unknown> = {};
    if (label) account.label = label;
    if (apiKey) account.apiKey = apiKey;
    if (apiKeyEnv) account.apiKeyEnv = apiKeyEnv;
    accounts.push(account);
    entry.accounts = accounts;
  }

  // Validate the resulting provider entry against the core resolver before saving.
  resolveProviderConfig(raw as FreeCodeConfig, providerId, env);
  await writeRawConfig(configPath, raw);

  return {
    configPath,
    providerId,
    label,
    ...(apiKey ? { maskedKey: maskSecret(apiKey) } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    savedAs: useAccountSlot ? "account" : "primary",
    accountCount: storedCredentialCount(entry),
  };
}

export interface LoginOpenRouterResult extends LoginResult {
  label?: string;
}

/** Sign in with OpenRouter (OAuth PKCE) and store the obtained key in the config file. */
export async function loginOpenRouter(
  options: LoginOpenRouterOptions,
): Promise<LoginOpenRouterResult> {
  const obtained = await obtainOpenRouterKey(options);
  const label = options.label?.trim() || undefined;
  const added = await addProviderAccount({
    cwd: options.cwd,
    env: options.env ?? process.env,
    configPath: options.configPath,
    project: options.project,
    providerId: "openrouter",
    apiKey: obtained.key,
    label,
  });
  return {
    configPath: added.configPath,
    providerId: added.providerId,
    label: added.label,
    maskedKey: added.maskedKey ?? maskSecret(obtained.key),
    savedAs: added.savedAs,
    accountCount: added.accountCount,
    mode: obtained.mode,
  };
}

export interface ListAccountsOptions {
  cwd: string;
  env: Env;
  configPath?: string;
  project?: boolean;
  providerId?: string;
}

/** List configured accounts (from config, environment, and presets) with masked keys. */
export async function listProviderAccounts(
  options: ListAccountsOptions,
): Promise<ProviderAccountsListing[]> {
  const loaded = await loadConfig({
    cwd: options.cwd,
    configPath:
      options.configPath || options.project
        ? resolveConfigTarget(options)
        : undefined,
    env: options.env,
  });
  if (options.providerId?.trim()) {
    const id = normalizeProviderId(options.providerId);
    const resolved = resolveProviderForListing(loaded.config, id, options.env);
    return [resolved];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    const lower = id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ids.push(id);
  };
  for (const id of Object.keys(loaded.config.provider ?? {})) add(id);
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    if (preset.apiKeyEnv && options.env[preset.apiKeyEnv]) add(id);
  }
  const listings: ProviderAccountsListing[] = [];
  for (const id of ids) {
    try {
      listings.push(resolveProviderForListing(loaded.config, id, options.env));
    } catch (error) {
      listings.push({
        id,
        type: "unknown",
        accounts: [],
      });
      void error;
    }
  }
  return listings;
}

function resolveProviderForListing(
  config: FreeCodeConfig,
  id: string,
  env: Env,
): ProviderAccountsListing {
  const resolved = resolveProviderConfig(config, id, env);
  return {
    id: resolved.id,
    type: resolved.type,
    accounts: resolved.accounts.map((account, index) => ({
      index: index + 1,
      label: account.label,
      source: account.source,
      apiKeyEnv: account.apiKeyEnv,
      maskedKey: maskSecret(account.apiKey),
    })),
  };
}

export interface StoredAccountEntry {
  slot: "primary" | "account";
  accountIndex?: number;
  label?: string;
  apiKey?: string;
  apiKeyEnv?: string;
}

export interface RemoveAccountOptions {
  cwd: string;
  env: Env;
  configPath?: string;
  project?: boolean;
  providerId: string;
  /** 1-based stored account index or label. */
  selector: string;
}

export interface RemoveAccountResult {
  configPath: string;
  providerId: string;
  removed: { slot: "primary" | "account"; label?: string; maskedKey?: string; apiKeyEnv?: string };
  remaining: number;
}

function listStoredAccounts(entry: Record<string, unknown>): StoredAccountEntry[] {
  const result: StoredAccountEntry[] = [];
  if (typeof entry.apiKey === "string" || typeof entry.apiKeyEnv === "string") {
    result.push({
      slot: "primary",
      label: "primary",
      apiKey: typeof entry.apiKey === "string" ? entry.apiKey : undefined,
      apiKeyEnv: typeof entry.apiKeyEnv === "string" ? entry.apiKeyEnv : undefined,
    });
  }
  if (Array.isArray(entry.accounts)) {
    entry.accounts.forEach((account, index) => {
      if (!isRecord(account)) return;
      result.push({
        slot: "account",
        accountIndex: index,
        label: typeof account.label === "string" && account.label.trim() ? account.label.trim() : `account ${index + 1}`,
        apiKey: typeof account.apiKey === "string" ? account.apiKey : undefined,
        apiKeyEnv: typeof account.apiKeyEnv === "string" ? account.apiKeyEnv : undefined,
      });
    });
  }
  return result;
}

/** Remove a stored key/account (by 1-based index or label) from the config file. */
export async function removeProviderAccount(
  options: RemoveAccountOptions,
): Promise<RemoveAccountResult> {
  const configPath = resolveConfigTarget(options);
  const providerId = normalizeProviderId(options.providerId);
  const raw = await readRawConfig(configPath);
  const providers = isRecord(raw.provider) ? raw.provider : undefined;
  if (!providers) throw new Error(`No providers configured in ${configPath}.`);
  const entryKey = findProviderEntryKey(providers, providerId);
  if (!entryKey) throw new Error(`Provider "${providerId}" is not configured in ${configPath}.`);
  const entry = providers[entryKey];
  if (!isRecord(entry)) throw new Error(`provider.${entryKey} in ${configPath} must be an object.`);
  const stored = listStoredAccounts(entry);
  if (stored.length === 0) {
    throw new Error(`Provider "${providerId}" has no keys stored in ${configPath}.`);
  }
  const selector = options.selector.trim();
  if (!selector) throw new Error('Specify an account number or label, or use "freecode auth list" first.');
  let chosen: StoredAccountEntry | undefined;
  if (/^[0-9]+$/.test(selector)) {
    const index = Number(selector);
    chosen = stored[index - 1];
    if (!chosen) {
      throw new Error(`Account ${index} does not exist for "${providerId}" (1-${stored.length}).`);
    }
  } else {
    const lower = selector.toLowerCase();
    const matches = stored.filter((account) => (account.label ?? "").toLowerCase() === lower);
    if (matches.length === 0) {
      throw new Error(`No stored account labeled "${selector}" for "${providerId}".`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Multiple accounts are labeled "${selector}" for "${providerId}". Use an index from "freecode auth list".`,
      );
    }
    chosen = matches[0];
  }
  if (chosen.slot === "primary") {
    delete entry.apiKey;
    delete entry.apiKeyEnv;
  } else if (typeof chosen.accountIndex === "number" && Array.isArray(entry.accounts)) {
    const nextAccounts = [...entry.accounts];
    nextAccounts.splice(chosen.accountIndex, 1);
    if (nextAccounts.length > 0) entry.accounts = nextAccounts;
    else delete entry.accounts;
  }
  await writeRawConfig(configPath, raw);
  return {
    configPath,
    providerId: entryKey,
    removed: {
      slot: chosen.slot,
      label: chosen.label,
      ...(chosen.apiKey ? { maskedKey: maskSecret(chosen.apiKey) } : {}),
      ...(chosen.apiKeyEnv ? { apiKeyEnv: chosen.apiKeyEnv } : {}),
    },
    remaining: storedCredentialCount(entry),
  };
}

export function isSupportedLoginProvider(providerId: string): boolean {
  return SUPPORTED_LOGIN_PROVIDERS.has(normalizeProviderId(providerId));
}
