import readline from "node:readline";
import type { FreeCodeConfig } from "../core/config.ts";
import type { AgentEvent, PermissionRequest, Provider, Session } from "../core/types.ts";
import type { SessionStore } from "../core/types.ts";
import { runAgent } from "../core/agent.ts";
import { compactSession } from "../core/compaction.ts";
import { VERSION } from "../version.ts";
import type { NodeRuntime } from "./runtime.ts";
import { createNodeRuntime } from "./runtime.ts";
import type { Style } from "./ui.ts";
import { previewText } from "./ui.ts";
import { listModelOptions } from "./models.ts";
import { formatSessionTable } from "./ui.ts";

type Env = Record<string, string | undefined>;

const HELP_TEXT = `Commands:
  /help               Show this help
  /new                Start a new session
  /sessions [query]   List recent saved sessions, optionally filtered by a text query
  /open <id>          Switch to a saved session
  /model [provider/model]  Show or change the model
  /compact            Summarize older messages to reduce context size
  /auto               Toggle auto-approval of "ask" permissions
  /plan               Toggle read-only plan mode (blocks edit/bash/mcp)
  /clear              Clear the terminal
  /pwd                Show the workspace directory
  /exit, /quit        Exit FreeCode

Input tips:
  - End a line with \\ to continue on the next line.
  - Ctrl+C aborts the current response; press it at the prompt to exit.
`;

export interface InteractiveOptions {
  cwd: string;
  config: FreeCodeConfig;
  env: Env;
  store: SessionStore;
  session: Session;
  runtime: NodeRuntime;
  fallbackNotice: boolean;
  autoApprove: boolean;
  planMode: boolean;
  style: Style;
  /** Shared provider cache so account rotation survives /model and /open switches. */
  providerCache?: Map<string, Provider>;
}

export async function runInteractive(options: InteractiveOptions): Promise<number> {
  const { cwd, config, env, store, style } = options;
  let session = options.session;
  let runtime = options.runtime;
  let currentModelRef = runtime.model.ref;
  let autoApprove = options.autoApprove;
  let planMode = options.planMode;

  const output = process.stdout;
  const input = process.stdin;
  const rl = readline.createInterface({
    input,
    output,
    terminal: true,
    historySize: 200,
  });
  const lineIterator = rl[Symbol.asyncIterator]();
  let closed = false;
  let activeController: AbortController | undefined;
  rl.on("close", () => {
    closed = true;
  });
  rl.on("SIGINT", () => {
    if (activeController) {
      activeController.abort();
    } else {
      output.write("\n");
      rl.close();
    }
  });

  async function nextLine(): Promise<string | null> {
    if (closed) return null;
    const result = await lineIterator.next();
    if (result.done) {
      closed = true;
      return null;
    }
    return result.value;
  }

  async function readInput(primaryPrompt: string): Promise<string | null> {
    output.write(primaryPrompt);
    const first = await nextLine();
    if (first === null) return null;
    const parts: string[] = [];
    let line = first;
    while (line.endsWith("\\")) {
      parts.push(line.slice(0, -1));
      output.write(style.dim("... "));
      const continuation = await nextLine();
      if (continuation === null) break;
      line = continuation;
    }
    parts.push(line);
    return parts.join("\n");
  }

  async function askPermission(request: PermissionRequest): Promise<boolean> {
    output.write(
      `\n${style.yellow("Allow")} ${style.bold(request.tool)} ${style.dim(request.summary)}? ${style.dim("[y/N]")} `,
    );
    const answer = await nextLine();
    if (answer === null) return false;
    return /^y(es)?$/i.test(answer.trim());
  }

  output.write(
    `${style.bold(`FreeCode v${VERSION}`)} ${style.dim("· AGPL-3.0 ·")} ${style.cyan(currentModelRef)}\n`,
  );
  if (options.fallbackNotice) {
    output.write(
      `${style.yellow("No model credentials found; using the offline mock/echo demo model.")} ${style.dim("Configure a provider or use /model provider/model.")}\n`,
    );
  }
  output.write(style.dim(`cwd: ${cwd} · session: ${session.id}`));
  if (session.messages.length > 0) output.write(style.dim(` · resumed (${session.messages.length} messages)`));
  output.write(`\n${style.dim("Type /help for commands, Ctrl+C to abort or exit.")}\n`);

  let running = true;
  while (running) {
    if (closed) break;
    const line = await readInput(style.cyan("› "));
    if (line === null) break;
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("/")) {
      const space = trimmed.indexOf(" ");
      const command = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
      const argument = space === -1 ? "" : trimmed.slice(space + 1).trim();
      try {
        switch (command) {
          case "/help":
            output.write(`\n${HELP_TEXT}\n`);
            break;
          case "/exit":
          case "/quit":
            running = false;
            break;
          case "/new": {
            session = await store.create({ cwd, model: currentModelRef });
            output.write(`${style.dim("Started new session")} ${session.id}\n`);
            break;
          }
          case "/sessions": {
            const matching = argument ? await store.search(argument) : await store.list();
            const summaries = matching.slice(0, 10);
            if (argument && summaries.length === 0) {
              output.write(`${style.yellow("No sessions matching:")} ${argument}\n`);
            } else {
              output.write(`\n${formatSessionTable(summaries)}\n`);
            }
            break;
          }
          case "/open":
          case "/resume": {
            if (!argument) {
              output.write(`${style.yellow("Usage:")} /open <session-id>\n`);
              break;
            }
            const loaded = await store.load(argument);
            if (!loaded) {
              output.write(`${style.red("Session not found:")} ${argument}\n`);
              break;
            }
            session = loaded;
            if (loaded.model && loaded.model !== currentModelRef) {
              try {
                const nextRuntime = await createNodeRuntime({
                  cwd,
                  config,
                  env,
                  modelRef: loaded.model,
                  providerCache: options.providerCache,
                });
                await runtime.close();
                runtime = nextRuntime;
                currentModelRef = runtime.model.ref;
                for (const warning of runtime.warnings) {
                  process.stderr.write(`Warning: ${warning}\n`);
                }
              } catch (error) {
                output.write(
                  `${style.yellow("Could not switch to session model:")} ${error instanceof Error ? error.message : String(error)}\n`,
                );
              }
            }
            output.write(
              `${style.dim("Opened session")} ${session.id} ${style.dim(`(${session.messages.length} messages)`)}\n`,
            );
            break;
          }
          case "/model": {
            if (!argument) {
              output.write(`\nCurrent model: ${style.cyan(currentModelRef)}\n`);
              const optionsList = listModelOptions(config, env);
              for (const option of optionsList.slice(0, 40)) {
                const marker = option.ref === currentModelRef ? "●" : option.available ? "○" : "·";
                const status = option.available ? "" : style.dim(" (not configured)");
                output.write(`  ${marker} ${option.ref}${status}\n`);
              }
              output.write(style.dim("Use /model provider/model to change. Custom model IDs are allowed.\n"));
              break;
            }
            const nextRuntime = await createNodeRuntime({
              cwd,
              config,
              env,
              modelRef: argument,
              providerCache: options.providerCache,
            });
            await runtime.close();
            runtime = nextRuntime;
            currentModelRef = runtime.model.ref;
            session.model = currentModelRef;
            await store.save(session);
            for (const warning of runtime.warnings) {
              process.stderr.write(`Warning: ${warning}\n`);
            }
            output.write(`${style.dim("Model set to")} ${style.cyan(currentModelRef)}\n`);
            break;
          }
          case "/compact": {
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
            if (result.compacted) {
              await store.save(session);
              output.write(
                `${style.dim("Compacted context:")} summarized ${result.removedMessages} earlier messages, kept ${result.keptMessages}.\n`,
              );
            } else {
              output.write(`${style.yellow("Nothing to compact yet.")}\n`);
            }
            break;
          }
          case "/auto":
            autoApprove = !autoApprove;
            output.write(`${style.dim("Auto-approve:")} ${autoApprove ? style.green("on") : style.yellow("off")}\n`);
            break;
          case "/plan":
            planMode = !planMode;
            output.write(`${style.dim("Plan mode:")} ${planMode ? style.yellow("on (read-only)") : "off"}\n`);
            break;
          case "/clear":
            if (output.isTTY) output.write("\x1b[2J\x1b[H");
            break;
          case "/pwd":
            output.write(`${cwd}\n`);
            break;
          default:
            output.write(`${style.yellow("Unknown command:")} ${command}. Type /help for commands.\n`);
        }
      } catch (error) {
        output.write(`${style.red("Error:")} ${error instanceof Error ? error.message : String(error)}\n`);
      }
      continue;
    }

    const controller = new AbortController();
    activeController = controller;
    let streamedText = false;
    const onEvent = (event: AgentEvent): void => {
      switch (event.type) {
        case "text-delta":
          if (!streamedText) {
            output.write("\n");
            streamedText = true;
          }
          output.write(event.text);
          break;
        case "assistant-message":
          if (streamedText) output.write("\n");
          streamedText = false;
          break;
        case "tool-call":
          if (streamedText) {
            output.write("\n");
            streamedText = false;
          }
          output.write(
            `${style.dim("⚙")} ${style.cyan(event.call.name)} ${style.dim(previewText(event.summary, 120))}\n`,
          );
          break;
        case "permission-denied":
          output.write(`${style.red("✗ permission denied:")} ${event.reason}\n`);
          break;
        case "tool-result":
          if (event.result.isError) {
            output.write(`${style.red("  ✗ " + previewText(event.result.output, 240))}\n`);
          } else {
            output.write(`${style.dim("  ✓ " + previewText(event.result.output, 180))}\n`);
          }
          break;
        case "compaction":
          if (streamedText) {
            output.write("\n");
            streamedText = false;
          }
          output.write(
            `${style.dim(`↺ compacted context: summarized ${event.removedMessages} messages, kept ${event.keptMessages}`)}\n`,
          );
          break;
        case "error":
          output.write(`${style.red("Error:")} ${event.message}\n`);
          break;
        case "done":
          if (event.stoppedReason === "max_steps") {
            output.write(`${style.yellow("Stopped: reached the configured max steps.")}\n`);
          }
          break;
        default:
          break;
      }
    };

    try {
      const result = await runAgent(
        {
          provider: runtime.provider,
          model: runtime.model.ref,
          systemPrompt: runtime.systemPrompt,
          tools: runtime.tools,
          session,
          maxSteps: config.agent?.maxSteps,
          maxTokens: config.agent?.maxTokens,
          permission: config.permission,
          autoApprove,
          planMode,
          askPermission,
          titleModel: runtime.titleModel,
          compaction: runtime.compaction,
          onEvent,
          saveSession: (updated) => store.save(updated),
          signal: controller.signal,
        },
        trimmed,
      );
      session = result.session;
    } catch (error) {
      output.write(`${style.red("Error:")} ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      activeController = undefined;
    }
  }

  if (!closed) rl.close();
  await runtime.close();
  output.write(style.dim("Goodbye.") + "\n");
  return 0;
}
