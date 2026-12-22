import path from "node:path";
import process from "node:process";
import type { FreeCodeConfig } from "../core/config.ts";
import { detectDefaultModel, redactConfig } from "../core/config.ts";
import type { AgentEvent, Provider, Session } from "../core/types.ts";
import { createSession } from "../core/session.ts";
import { runAgent } from "../core/agent.ts";
import { compactSession } from "../core/compaction.ts";
import { NAME, VERSION } from "../version.ts";
import {
  createStyle,
  formatTimestamp,
  isColorEnabled,
  previewText,
} from "./ui.ts";
import { loadConfig } from "./config.ts";
import { FileSessionStore } from "./session-store.ts";
import { getConfigDir, getDataDir, getSessionsDir } from "./paths.ts";
import { createNodeRuntime } from "./runtime.ts";
import type { NodeRuntime } from "./runtime.ts";
import { listModelOptions, discoverModelOptions } from "./models.ts";
import type { ModelOption } from "./models.ts";
import { formatDiscoveredModel } from "../core/model-catalog.ts";
import { runInteractive } from "./interactive.ts";
import { runInit } from "./setup.ts";
import { startServer } from "./server.ts";
import {
  addProviderAccount,
  isSupportedLoginProvider,
  listProviderAccounts,
  loginOpenRouter,
  removeProviderAccount,
} from "./auth.ts";

const COMMANDS = new Set([
  "run",
  "serve",
  "sessions",
  "models",
  "config",
  "auth",
  "init",
  "version",
  "help",
]);

const HELP_TEXT = `FreeCode ${VERSION} — free, AGPL-licensed AI coding agent

Usage:
  freecode                              Start an interactive session
  freecode "prompt"                     Run a one-shot prompt
  freecode init [options]               Guided provider/model setup (writes config)
  freecode run [options] [prompt...]    Run one-shot (reads stdin if piped)
  freecode sessions [list|search|show|compact|delete]  Manage saved sessions
  freecode models [--json]              List models and provider readiness
  freecode models --refresh [--provider <id>] [--free]
                                        Fetch the live model catalog from providers
  freecode auth login [openrouter]      Sign in via browser/OAuth and save a key
  freecode auth add <provider> --api-key <key> [--label <name>]
                                        Store another key for a provider
  freecode auth list [provider]         List configured accounts with masked keys
  freecode auth remove <provider> <index|label>
                                        Remove a stored key from the config file
  freecode config [path|--json]         Show effective config (secrets redacted)
  freecode serve [options]              Start HTTP API + mobile-friendly web UI/PWA
  freecode version                      Show version

Options:
  -m, --model <provider/model>   Model to use (for example anthropic/claude-sonnet-4-5-20250929)
  -s, --session <id>             Continue or create a session with this id
  -c, --continue                 Continue the latest session for this directory
      --auto                     Auto-approve "ask" permissions (deny rules still apply)
      --plan                     Read-only plan mode (blocks edit, bash, mcp)
      --json                     Machine-readable output (NDJSON for run)
      --config <path>            Use a specific config file
  -h, --help                     Show this help
  -v, --version                  Show version

Init options (guided setup; flags skip the matching questions):
      --provider <id>            openrouter | anthropic | openai | deepseek | groq |
                                 mistral | xai | ollama | custom-openai | custom-anthropic | mock
      --api-key <key>            Store provider API key in the config (mode 0600)
      --base-url <url>           Custom provider base URL / override
      --model <provider/model>   Default model (or bare model ID for the chosen provider)
      --small-model <model>      Fast model for titles/compaction (same provider)
      --project                  Write ./freecode.json instead of global config
      --auto                     Auto-approve "ask" permissions by default
      --login                    Sign in with OpenRouter in the browser (no key paste)
      --manual                   Headless sign-in: print URL and paste the code/redirect URL
      --no-browser               Do not launch a browser automatically (OAuth callback only)

Auth options:
      --label <name>             Account label (stored with the key)
      --api-key-env <VAR>        Store an environment variable reference instead of a literal key
      --type <openai|anthropic>  Provider type when adding a new custom provider
      --base-url <url>           Base URL when adding a new custom provider
      --project                  Write ./freecode.json instead of global config
      --manual / --no-browser    Control the browser sign-in flow (see above)

Models discovery options:
      --refresh                  Fetch live models (OpenRouter catalog works without a key)
      --provider <id>            Query only this provider
      --free                     Keep only free models (e.g. OpenRouter :free models)

Serve options:
      --host <host>              Bind host (default 127.0.0.1; 0.0.0.0 for LAN)
      --port <port>              Port (default 4096)
      --cors                     Allow cross-origin browser clients
      --token <token>            Require Authorization: Bearer <token>

Environment:
  ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY,
  GROQ_API_KEY, MISTRAL_API_KEY, XAI_API_KEY, OLLAMA_HOST, FREECODE_MODEL,
  FREECODE_AUTO, FREECODE_CONFIG, FREECODE_CONFIG_DIR, FREECODE_DATA_DIR,
  BROWSER (browser command for OAuth sign-in),
  FREECODE_OAUTH_AUTHORIZE_URL / FREECODE_OAUTH_EXCHANGE_URL (self-hosted/test overrides)

Examples:
  freecode init                              # guided provider/model setup (offers OpenRouter browser sign-in)
  freecode init --provider openrouter --login --model anthropic/claude-sonnet-4.5
  freecode auth login openrouter --label personal
  freecode auth add openrouter --api-key sk-or-... --label work
  freecode models --refresh --provider openrouter --free
  freecode run --model mock/echo "hello"     # offline demo, no API key needed
  freecode serve --host 0.0.0.0 --port 4096  # open the web UI from a phone/tablet
`;

interface ParsedArgs {
  command?: string;
  positionals: string[];
  model?: string;
  sessionId?: string;
  continueSession: boolean;
  auto?: boolean;
  plan: boolean;
  json: boolean;
  configPath?: string;
  host?: string;
  port?: number;
  cors?: boolean;
  token?: string;
  provider?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  label?: string;
  type?: string;
  baseURL?: string;
  smallModel?: string;
  project?: boolean;
  login?: boolean;
  manual?: boolean;
  noBrowser?: boolean;
  refresh?: boolean;
  freeOnly?: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    continueSession: false,
    plan: false,
    json: false,
    help: false,
    version: false,
  };
  let stopFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!stopFlags && token === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && token.startsWith("-") && token !== "-") {
      let flag = token;
      let inlineValue: string | undefined;
      if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        if (eq !== -1) {
          flag = token.slice(0, eq);
          inlineValue = token.slice(eq + 1);
        }
      }
      const takeValue = (): string => {
        if (inlineValue !== undefined) return inlineValue;
        const next = argv[++i];
        if (next === undefined) throw new Error(`Option ${flag} requires a value`);
        return next;
      };
      switch (flag) {
        case "-m":
        case "--model":
          parsed.model = takeValue();
          break;
        case "-s":
        case "--session":
          parsed.sessionId = takeValue();
          break;
        case "-c":
        case "--continue":
          parsed.continueSession = true;
          break;
        case "--auto":
          parsed.auto = true;
          break;
        case "--plan":
          parsed.plan = true;
          break;
        case "--json":
          parsed.json = true;
          break;
        case "--config":
          parsed.configPath = takeValue();
          break;
        case "--host":
          parsed.host = takeValue();
          break;
        case "--port": {
          const raw = takeValue();
          const port = Number(raw);
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            throw new Error("--port must be an integer between 0 and 65535");
          }
          parsed.port = port;
          break;
        }
        case "--cors":
          parsed.cors = true;
          break;
        case "--token":
          parsed.token = takeValue();
          break;
        case "--provider":
          parsed.provider = takeValue();
          break;
        case "--api-key":
          parsed.apiKey = takeValue();
          break;
        case "--api-key-env":
          parsed.apiKeyEnv = takeValue();
          break;
        case "--label":
          parsed.label = takeValue();
          break;
        case "--type":
          parsed.type = takeValue();
          break;
        case "--base-url":
          parsed.baseURL = takeValue();
          break;
        case "--small-model":
          parsed.smallModel = takeValue();
          break;
        case "--project":
          parsed.project = true;
          break;
        case "--login":
          parsed.login = true;
          break;
        case "--manual":
          parsed.manual = true;
          break;
        case "--no-browser":
          parsed.noBrowser = true;
          break;
        case "--refresh":
          parsed.refresh = true;
          break;
        case "--free":
          parsed.freeOnly = true;
          break;
        case "-h":
        case "--help":
          parsed.help = true;
          break;
        case "-v":
        case "--version":
          parsed.version = true;
          break;
        default:
          throw new Error(`Unknown option: ${flag}`);
      }
      continue;
    }
    if (!parsed.command && COMMANDS.has(token)) {
      parsed.command = token;
    } else {
      parsed.positionals.push(token);
    }
  }
  return parsed;
}

function envTruthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildRunEventPrinter(options: {
  json: boolean;
  style: ReturnType<typeof createStyle>;
}): { onEvent: (event: AgentEvent) => void; finish: () => void } {
  const { json, style } = options;
  let wroteText = false;
  let lastCharWasNewline = true;

  function onEvent(event: AgentEvent): void {
    if (json) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
      return;
    }
    switch (event.type) {
      case "text-delta":
        process.stdout.write(event.text);
        wroteText = true;
        lastCharWasNewline = event.text.endsWith("\n");
        break;
      case "tool-call":
        process.stderr.write(
          `${style.dim("⚙")} ${style.cyan(event.call.name)} ${style.dim(event.summary)}\n`,
        );
        break;
      case "permission-denied":
        process.stderr.write(`${style.red("✗ permission denied:")} ${event.reason}\n`);
        break;
      case "tool-result":
        if (event.result.isError) {
          process.stderr.write(`${style.red("  ✗ " + previewText(event.result.output, 300))}\n`);
        } else {
          process.stderr.write(`${style.dim("  ✓ " + previewText(event.result.output, 200))}\n`);
        }
        break;
      case "compaction":
        process.stderr.write(
          `${style.dim(`↺ compacted context: summarized ${event.removedMessages} messages, kept ${event.keptMessages}`)}\n`,
        );
        break;
      case "error":
        process.stderr.write(`${style.red("Error:")} ${event.message}\n`);
        break;
      case "done":
        if (event.stoppedReason === "max_steps") {
          process.stderr.write(style.yellow("Stopped: reached the configured max steps.\n"));
        }
        break;
      default:
        break;
    }
  }

  function finish(): void {
    if (!json && wroteText && !lastCharWasNewline) process.stdout.write("\n");
  }

  return { onEvent, finish };
}

async function resolveExistingSession(
  store: FileSessionStore,
  options: ParsedArgs,
  cwd: string,
): Promise<Session | null> {
  if (options.sessionId) {
    const existing = await store.load(options.sessionId);
    if (existing) return existing;
    const session = createSession({
      cwd,
      id: options.sessionId,
      model: options.model,
    });
    await store.save(session);
    return session;
  }
  if (options.continueSession) {
    const latest = (await store.latest(cwd)) ?? (await store.latest());
    if (latest) return latest;
  }
  return null;
}

async function commandRun(
  parsed: ParsedArgs,
  loaded: Awaited<ReturnType<typeof loadConfig>>,
  env: Record<string, string | undefined>,
): Promise<number> {
  const cwd = process.cwd();
  let prompt = parsed.positionals.join(" ").trim();
  if (!prompt) {
    if (!process.stdin.isTTY) {
      prompt = await readStdin();
    }
  }
  if (!prompt) throw new Error('No prompt provided. Usage: freecode run "your prompt"');

  const store = new FileSessionStore(getSessionsDir(env));
  const existing = await resolveExistingSession(store, parsed, cwd);
  const modelRef = parsed.model ?? existing?.model ?? undefined;
  const runtime = await createNodeRuntime({
    cwd: existing?.cwd ?? cwd,
    config: loaded.config,
    env,
    modelRef,
  });
  for (const warning of runtime.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }
  let session = existing;
  if (!session) {
    session = await store.create({ cwd, model: runtime.model.ref });
  }

  const autoApprove =
    parsed.auto === true || loaded.config.autoApprove === true || envTruthy(env.FREECODE_AUTO);
  const style = createStyle(isColorEnabled(process.stderr));
  const printer = buildRunEventPrinter({ json: parsed.json, style });

  try {
    await runAgent(
      {
        provider: runtime.provider,
        model: runtime.model.ref,
        systemPrompt: runtime.systemPrompt,
        tools: runtime.tools,
        session,
        maxSteps: loaded.config.agent?.maxSteps,
        maxTokens: loaded.config.agent?.maxTokens,
        permission: loaded.config.permission,
        autoApprove,
        planMode: parsed.plan,
        titleModel: runtime.titleModel,
        compaction: runtime.compaction,
        onEvent: printer.onEvent,
        saveSession: (updated) => store.save(updated),
      },
      prompt,
    );
  } catch (error) {
    if (!parsed.json) {
      // The agent already emitted an error event; return a failing exit code.
    }
    return 1;
  } finally {
    printer.finish();
    await runtime.close();
  }
  return 0;
}

async function commandInteractive(
  parsed: ParsedArgs,
  loaded: Awaited<ReturnType<typeof loadConfig>>,
  env: Record<string, string | undefined>,
): Promise<number> {
  const cwd = process.cwd();
  const store = new FileSessionStore(getSessionsDir(env));
  const existing = await resolveExistingSession(store, parsed, cwd);

  let modelRef = parsed.model ?? existing?.model ?? detectDefaultModel(loaded.config, env);
  let fallbackNotice = false;
  if (!modelRef) {
    modelRef = "mock/echo";
    fallbackNotice = true;
  }

  const providerCache = new Map<string, Provider>();
  let runtime: NodeRuntime;
  try {
    runtime = await createNodeRuntime({
      cwd: existing?.cwd ?? cwd,
      config: loaded.config,
      env,
      modelRef,
      providerCache,
    });
  } catch (error) {
    process.stderr.write(`Error: ${errorText(error)}\n`);
    return 1;
  }
  for (const warning of runtime.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }

  let session = existing;
  if (!session) {
    session = await store.create({ cwd, model: runtime.model.ref });
  }

  const style = createStyle(isColorEnabled(process.stdout));
  const autoApprove =
    parsed.auto === true || loaded.config.autoApprove === true || envTruthy(env.FREECODE_AUTO);
  return await runInteractive({
    cwd: session.cwd,
    config: loaded.config,
    env,
    store,
    session,
    runtime,
    fallbackNotice,
    autoApprove,
    planMode: parsed.plan,
    style,
    providerCache,
  });
}

async function commandServe(
  parsed: ParsedArgs,
  loaded: Awaited<ReturnType<typeof loadConfig>>,
  env: Record<string, string | undefined>,
): Promise<number> {
  const running = await startServer({
    cwd: process.cwd(),
    config: loaded.config,
    env,
    host: parsed.host,
    port: parsed.port,
    cors: parsed.cors,
    token: parsed.token,
  });
  process.stdout.write(
    `${createStyle(isColorEnabled(process.stdout)).bold(`${NAME} server v${VERSION}`)} listening on ${running.url}\n` +
      `  Web UI (desktop / Android / iOS PWA): ${running.url}/\n` +
      `  API: ${running.url}/api\n` +
      `  Health: ${running.url}/health\n` +
      (running.host === "0.0.0.0" || running.host === "::"
        ? "  Bound to all interfaces — set --token or FREECODE_SERVER_TOKEN on untrusted networks.\n"
        : ""),
  );
  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await running.close();
  return 0;
}

async function commandSessions(
  parsed: ParsedArgs,
  env: Record<string, string | undefined>,
): Promise<number> {
  const store = new FileSessionStore(getSessionsDir(env));
  const subcommand = parsed.positionals[0] ?? "list";
  const idArg = parsed.positionals[1];

  if (subcommand === "list") {
    const summaries = await store.list();
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ sessions: summaries }, null, 2)}\n`);
      return 0;
    }
    if (summaries.length === 0) {
      process.stdout.write("No sessions found.\n");
      return 0;
    }
    for (const summary of summaries) {
      process.stdout.write(
        `${summary.id}  ${formatTimestamp(summary.updatedAt)}  ${summary.messageCount.toString().padStart(3)} msgs  ${summary.title}\n`,
      );
    }
    return 0;
  }

  if (subcommand === "search" || subcommand === "find") {
    const query = parsed.positionals.slice(1).join(" ").trim();
    if (!query) throw new Error("Usage: freecode sessions search <query>");
    const summaries = await store.search(query);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ query, sessions: summaries }, null, 2)}\n`);
      return 0;
    }
    if (summaries.length === 0) {
      process.stdout.write(`No sessions matching "${query}".\n`);
      return 0;
    }
    for (const summary of summaries) {
      process.stdout.write(
        `${summary.id}  ${formatTimestamp(summary.updatedAt)}  ${summary.messageCount.toString().padStart(3)} msgs  ${summary.title}\n`,
      );
    }
    return 0;
  }

  if (subcommand === "show") {
    if (!idArg) throw new Error("Usage: freecode sessions show <id>");
    const session = await store.load(idArg);
    if (!session) {
      process.stderr.write(`Session not found: ${idArg}\n`);
      return 1;
    }
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(session, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`${session.id} — ${session.title}\n`);
    process.stdout.write(`cwd: ${session.cwd}\n`);
    process.stdout.write(`model: ${session.model ?? "(unset)"}\n`);
    process.stdout.write(`created: ${session.createdAt}  updated: ${session.updatedAt}\n`);
    process.stdout.write(`messages: ${session.messages.length}\n---\n`);
    for (const message of session.messages) {
      if (message.role === "user") {
        process.stdout.write(`\n[user]\n${message.content}\n`);
      } else if (message.role === "assistant") {
        process.stdout.write(`\n[assistant]\n${message.content || "(no text)"}\n`);
        for (const call of message.toolCalls ?? []) {
          process.stdout.write(`  -> ${call.name} ${previewText(call.arguments, 200)}\n`);
        }
      } else {
        const errorLabel = message.isError ? " (error)" : "";
        process.stdout.write(
          `\n[tool ${message.toolName ?? "unknown"}${errorLabel}]\n${previewText(message.content, 2000)}\n`,
        );
      }
    }
    return 0;
  }

  if (subcommand === "compact") {
    if (!idArg) throw new Error("Usage: freecode sessions compact <id>");
    const session = await store.load(idArg);
    if (!session) {
      process.stderr.write(`Session not found: ${idArg}\n`);
      return 1;
    }
    let runtime: NodeRuntime;
    try {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      runtime = await createNodeRuntime({
        cwd: session.cwd,
        config: loaded.config,
        env,
        modelRef: session.model ?? undefined,
      });
    } catch (error) {
      process.stderr.write(`Error: ${errorText(error)}\n`);
      return 1;
    }
    try {
      for (const warning of runtime.warnings) {
        process.stderr.write(`Warning: ${warning}\n`);
      }
      const summaryModel = runtime.compaction.model ?? {
        provider: runtime.provider,
        model: runtime.model.model,
      };
      const result = await compactSession(session, {
        provider: summaryModel.provider,
        model: summaryModel.model,
        keepTokens: runtime.compaction.keepTokens,
        force: true,
      });
      if (result.compacted) await store.save(session);
      if (parsed.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              session,
              compacted: result.compacted,
              removedMessages: result.removedMessages,
              keptMessages: result.keptMessages,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      if (result.compacted) {
        process.stdout.write(
          `Compacted session ${session.id}: summarized ${result.removedMessages} messages, kept ${result.keptMessages}.\n`,
        );
      } else {
        process.stdout.write(`Nothing to compact in session ${session.id}.\n`);
      }
      return 0;
    } finally {
      await runtime.close();
    }
  }

  if (subcommand === "delete" || subcommand === "rm") {
    if (!idArg) throw new Error("Usage: freecode sessions delete <id>");
    const deleted = await store.delete(idArg);
    if (!deleted) {
      process.stderr.write(`Session not found: ${idArg}\n`);
      return 1;
    }
    process.stdout.write(`Deleted session ${idArg}.\n`);
    return 0;
  }

  throw new Error(`Unknown sessions subcommand: ${subcommand}. Use list, search, show, compact, or delete.`);
}

async function commandInit(
  parsed: ParsedArgs,
  env: Record<string, string | undefined>,
): Promise<number> {
  return await runInit({
    cwd: process.cwd(),
    env,
    configPath: parsed.configPath,
    project: parsed.project,
    provider: parsed.provider,
    apiKey: parsed.apiKey,
    baseURL: parsed.baseURL,
    model: parsed.model,
    smallModel: parsed.smallModel,
    auto: parsed.auto,
    login: parsed.login,
    manual: parsed.manual,
    noBrowser: parsed.noBrowser,
  });
}

async function commandAuth(
  parsed: ParsedArgs,
  env: Record<string, string | undefined>,
): Promise<number> {
  const sub = (parsed.positionals[0] ?? "list").toLowerCase();
  const providerArg = parsed.positionals[1] ?? parsed.provider;

  if (sub === "login") {
    const provider = (providerArg ?? "openrouter").trim().toLowerCase();
    if (!isSupportedLoginProvider(provider)) {
      throw new Error(
        `Browser login is only available for OpenRouter (requested "${provider}"). Use \`freecode auth add ${provider} --api-key <key>\` for other providers.`,
      );
    }
    const output = parsed.json ? process.stderr : process.stdout;
    const result = await loginOpenRouter({
      cwd: process.cwd(),
      env,
      configPath: parsed.configPath,
      project: parsed.project,
      label: parsed.label,
      keyLabel: parsed.label?.trim() || "FreeCode",
      manual: parsed.manual,
      noBrowser: parsed.noBrowser,
      log: (message) => output.write(`${message}\n`),
      output,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      `\nSigned in to OpenRouter: saved ${result.savedAs === "primary" ? "the primary key" : `account${result.label ? ` "${result.label}"` : ""}`} (${result.maskedKey}) to ${result.configPath}\n` +
        `Configured keys for openrouter: ${result.accountCount}. Add more with \`freecode auth login openrouter --label work\` or \`freecode auth add openrouter --api-key <key>\`.\n`,
    );
    return 0;
  }

  if (sub === "add") {
    if (!providerArg) {
      throw new Error(
        "Usage: freecode auth add <provider> --api-key <key> [--label <name>] [--api-key-env <VAR>]",
      );
    }
    let apiKey = parsed.apiKey;
    if (apiKey === "-") apiKey = (await readStdin()).trim();
    if ((apiKey === undefined || apiKey === "") && !parsed.apiKeyEnv) {
      throw new Error("Pass --api-key <key> (or - to read stdin) or --api-key-env <VAR>.");
    }
    if (parsed.type && !["openai", "anthropic", "mock"].includes(parsed.type)) {
      throw new Error("--type must be openai, anthropic, or mock.");
    }
    const result = await addProviderAccount({
      cwd: process.cwd(),
      env,
      configPath: parsed.configPath,
      project: parsed.project,
      providerId: providerArg,
      apiKey: apiKey || undefined,
      apiKeyEnv: parsed.apiKeyEnv,
      label: parsed.label,
      baseURL: parsed.baseURL,
      type: parsed.type as "openai" | "anthropic" | "mock" | undefined,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    const shown = result.maskedKey
      ? `key ${result.maskedKey}`
      : `environment variable ${result.apiKeyEnv}`;
    process.stdout.write(
      `Added ${shown}${result.label ? ` (${result.label})` : ""} to provider "${result.providerId}" as ${result.savedAs === "primary" ? "the primary key" : result.accountCount > 1 ? "the next fallback account" : "an account"} (${result.accountCount} configured).\n` +
        `Saved to ${result.configPath}\n`,
    );
    return 0;
  }

  if (sub === "list" || sub === "ls") {
    const listings = await listProviderAccounts({
      cwd: process.cwd(),
      env,
      configPath: parsed.configPath,
      project: parsed.project,
      providerId: providerArg,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ providers: listings }, null, 2)}\n`);
      return 0;
    }
    if (listings.length === 0) {
      process.stdout.write(
        "No provider accounts configured. Run `freecode auth login openrouter` or `freecode auth add <provider> --api-key <key>`.\n",
      );
      return 0;
    }
    for (const listing of listings) {
      process.stdout.write(`${listing.id} (${listing.type})\n`);
      if (listing.accounts.length === 0) {
        process.stdout.write("  (no usable keys)\n");
        continue;
      }
      for (const account of listing.accounts) {
        const parts: string[] = [];
        if (account.label) parts.push(account.label);
        parts.push(account.maskedKey);
        if (account.apiKeyEnv) parts.push(`env:${account.apiKeyEnv}`);
        process.stdout.write(`  ${account.index}. ${parts.join(" · ")} [${account.source}]\n`);
      }
    }
    return 0;
  }

  if (sub === "remove" || sub === "rm") {
    const selector = parsed.positionals[2] ?? parsed.label;
    if (!providerArg || !selector) {
      throw new Error("Usage: freecode auth remove <provider> <index|label>");
    }
    const result = await removeProviderAccount({
      cwd: process.cwd(),
      env,
      configPath: parsed.configPath,
      project: parsed.project,
      providerId: providerArg,
      selector,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    const shown = result.removed.maskedKey
      ? ` (${result.removed.maskedKey})`
      : result.removed.apiKeyEnv
        ? ` (env:${result.removed.apiKeyEnv})`
        : "";
    process.stdout.write(
      `Removed ${result.removed.label ?? result.removed.slot}${shown} from "${result.providerId}". ${result.remaining} stored key${result.remaining === 1 ? "" : "s"} remaining.\n`,
    );
    return 0;
  }

  throw new Error(`Unknown auth subcommand: ${sub}. Use login, add, list, or remove.`);
}

async function commandModels(
  parsed: ParsedArgs,
  loaded: Awaited<ReturnType<typeof loadConfig>>,
  env: Record<string, string | undefined>,
): Promise<number> {
  if (parsed.refresh) {
    const result = await discoverModelOptions(loaded.config, env, {
      provider: parsed.provider,
      freeOnly: parsed.freeOnly,
    });
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            models: result.models,
            warnings: result.warnings,
            provider: parsed.provider ?? null,
            freeOnly: Boolean(parsed.freeOnly),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    for (const warning of result.warnings) process.stderr.write(`Warning: ${warning}\n`);
    if (result.models.length === 0) {
      process.stdout.write(
        result.warnings.length > 0
          ? "No live models returned.\n"
          : "No models discovered. Pass --provider openrouter to browse its public catalog, or set a provider API key in the environment or config.\n",
      );
      return 0;
    }
    for (const option of result.models) {
      const tags: string[] = [];
      const meta = formatDiscoveredModel({
        id: option.model,
        name: option.name,
        contextLength: option.contextLength,
        promptPricePerMillion: option.promptPricePerMillion,
        completionPricePerMillion: option.completionPricePerMillion,
        free: option.free,
      });
      if (meta) tags.push(meta);
      if (option.name) tags.push(option.name);
      if (option.isDefault) tags.push("default");
      process.stdout.write(
        `${option.ref.padEnd(52)}${tags.length > 0 ? `  ${tags.join(" · ")}` : ""}\n`,
      );
    }
    return 0;
  }
  const optionsList: ModelOption[] = listModelOptions(loaded.config, env);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify({ models: optionsList }, null, 2)}\n`);
    return 0;
  }
  if (optionsList.length === 0) {
    process.stdout.write("No models available.\n");
    return 0;
  }
  for (const option of optionsList) {
    const marker = option.isDefault ? "*" : " ";
    const status = option.available
      ? "ready"
      : option.apiKeyEnv
        ? `needs ${option.apiKeyEnv}`
        : "not configured";
    process.stdout.write(
      `${marker} ${option.ref.padEnd(52)} [${status}]${option.source === "custom" ? " (custom)" : ""}\n`,
    );
  }
  process.stdout.write("\n* = default model. Any model ID accepted by the provider works with --model provider/model.\n");
  return 0;
}

function commandConfig(
  parsed: ParsedArgs,
  loaded: Awaited<ReturnType<typeof loadConfig>>,
  env: Record<string, string | undefined>,
): number {
  const redacted = redactConfig(loaded.config);
  if (parsed.positionals[0] === "path" && !parsed.json) {
    process.stdout.write(`config dir: ${getConfigDir(env)}\n`);
    process.stdout.write(`global config: ${loaded.globalPath}\n`);
    process.stdout.write(`project config: ${loaded.projectPath ?? "(none)"}\n`);
    process.stdout.write(`data dir: ${getDataDir(env)}\n`);
    return 0;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
    return 0;
  }
  process.stdout.write("Config files:\n");
  if (loaded.sources.length === 0) process.stdout.write("  (none; using defaults)\n");
  for (const source of loaded.sources) process.stdout.write(`  ${source}\n`);
  process.stdout.write(`Data dir: ${loaded.dataDir}\n`);
  process.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`Error: ${errorText(error)}\nRun "freecode --help" for usage.\n`);
    return 1;
  }

  if (parsed.version || parsed.command === "version") {
    process.stdout.write(`${NAME} ${VERSION}\n`);
    return 0;
  }
  if (parsed.help || parsed.command === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (!parsed.command) {
    if (parsed.positionals.length > 0) parsed.command = "run";
    else if (!process.stdin.isTTY) parsed.command = "run";
    else parsed.command = "interactive";
  }

  const env = process.env;
  try {
    if (parsed.command === "run") {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      return await commandRun(parsed, loaded, env);
    }
    if (parsed.command === "interactive") {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      return await commandInteractive(parsed, loaded, env);
    }
    if (parsed.command === "serve") {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      return await commandServe(parsed, loaded, env);
    }
    if (parsed.command === "sessions") {
      return await commandSessions(parsed, env);
    }
    if (parsed.command === "init") {
      return await commandInit(parsed, env);
    }
    if (parsed.command === "auth") {
      return await commandAuth(parsed, env);
    }
    if (parsed.command === "models") {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      return await commandModels(parsed, loaded, env);
    }
    if (parsed.command === "config") {
      const loaded = await loadConfig({
        cwd: process.cwd(),
        configPath: parsed.configPath,
        env,
      });
      return commandConfig(parsed, loaded, env);
    }
    throw new Error(`Unknown command: ${parsed.command}`);
  } catch (error) {
    process.stderr.write(`Error: ${errorText(error)}\n`);
    return 1;
  }
}

export type { FreeCodeConfig };
