# FreeCode

A free, open-source (AGPL-3.0), OpenCode-like AI coding agent that runs in the terminal, in the browser as an installable PWA, and on Android and iOS.

- **Zero runtime dependencies** — built only on Node.js built-ins. The only dev dependencies are TypeScript, `@types/node`, and esbuild.
- **Works everywhere** — Linux, macOS, and Windows terminals; a mobile-first web app / PWA for Android, iOS, and desktop; a local browser-only mode that works offline with the built-in demo model.
- **Your choice of model** — Anthropic, OpenAI, OpenRouter, DeepSeek, Groq, Mistral, xAI, Ollama, any OpenAI- or Anthropic-compatible endpoint, or the offline `mock/echo` demo provider.
- **Real coding tools** — `read`, `write`, `edit`, `glob`, `grep`, `webfetch`, and `bash` (Node only), with allow/ask/deny permissions, plan mode, and abortable runs.
- **MCP servers** — connect local (stdio) and remote (Streamable HTTP) Model Context Protocol servers and expose their tools to the agent.
- **Subagents** — the `task` tool delegates focused, self-contained work to a nested agent loop with fresh context.
- **Context compaction** — long sessions automatically summarize older turns (using `smallModel` when configured) and keep recent turns verbatim; compact manually from the CLI, REPL, API, or web UI.
- **Sessions that persist** — stored on disk in Node, in the API server, or in `localStorage` in the browser; set `smallModel` for concise generated titles, and search sessions by title or message content from the CLI, API, and web sidebar.

> FreeCode is an independent implementation written from scratch. OpenCode and other coding agents are used only as behavioral references.

## Requirements

| Use case | Requirement |
| --- | --- |
| Built CLI / server (`bin/freecode.js`, `dist/cli.js`) | Node.js 20 or newer |
| Running from source (`npm run dev`, `npm test`) | Node.js 22.6+ (developed and tested on Node 22.23.5) |
| Browser UI / PWA | Any modern browser (Chrome, Edge, Firefox, Safari 16.4+) |
| Web smoke test (`npm run smoke:web`) | Chrome or Chromium (set `CHROME_PATH` if it is not auto-detected) |

## Quick start

```bash
npm install
npm run build            # compiles dist/ and bundles the web UI into dist/web/

# Offline demo — no API key needed
node bin/freecode.js run --model mock/echo "hello"

# Interactive terminal session
node bin/freecode.js

# HTTP API + web UI / PWA
node bin/freecode.js serve
```

Or install the `freecode` command on your `PATH`:

```bash
npm link                 # then: freecode --version
# or simply: ./bin/freecode.js --version
```

Set a provider API key to use a real model. FreeCode picks a default model automatically:

```bash
export ANTHROPIC_API_KEY=...        # default: anthropic/claude-sonnet-4-5-20250929
# or OPENAI_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY,
#    MISTRAL_API_KEY, XAI_API_KEY, OLLAMA_HOST
freecode run "add unit tests for the parser"
freecode run --model deepseek/deepseek-chat "explain src/core/agent.ts"
```

## CLI

```
freecode                              Start an interactive session
freecode "prompt"                     Run a one-shot prompt
freecode run [options] [prompt...]    Run one-shot (reads stdin if piped)
freecode sessions [list|search|show|compact|delete]  Manage saved sessions
freecode models [--json]              List models and provider readiness
freecode config [path|--json]         Show effective config (secrets redacted)
freecode serve [options]              Start HTTP API + mobile-friendly web UI/PWA
freecode version                      Show version
```

Options:

| Flag | Description |
| --- | --- |
| `-m, --model <provider/model>` | Model to use (for example `anthropic/claude-sonnet-4-5-20250929`) |
| `-s, --session <id>` | Continue a saved session, or create one with that id |
| `-c, --continue` | Continue the latest session for this directory |
| `--auto` | Auto-approve `ask` permissions (explicit `deny` rules and plan mode still apply) |
| `--plan` | Read-only plan mode (blocks `edit`, `bash`, and `mcp` tools) |
| `--json` | Machine-readable output (NDJSON events for `run`, pretty JSON for the rest) |
| `--config <path>` | Use a specific config file |
| `-h, --help`, `-v, --version` | Help / version |

Serve options: `--host <host>` (default `127.0.0.1`), `--port <port>` (default `4096`), `--cors`, `--token <token>`.

In `--json` mode, `freecode run` prints one `AgentEvent` JSON object per line: `user-message`, `step-start`, `text-delta`, `assistant-message`, `tool-call`, `tool-result`, `permission-denied`, `compaction`, `step-finish`, `error`, `done`. Prompts can also be piped through stdin:

```bash
echo "summarize README.md" | freecode run --model mock/echo --json
```

### Interactive mode

The default TTY mode supports multi-line input (end a line with `\`), `Ctrl+C` to abort a running response (press again at the prompt to exit), and these slash commands:

`/help`, `/new`, `/sessions [query]`, `/open <id>`, `/model [provider/model]`, `/compact`, `/auto`, `/plan`, `/clear`, `/pwd`, `/exit`, `/quit`.

### Searching sessions

`freecode sessions search <terms>` (alias `find`) lists saved sessions matching all whitespace-separated terms, case-insensitively, across the session id, title, cwd, model, message content, and tool names/arguments. Add `--json` for machine-readable output. In interactive mode `/sessions <query>` filters the recent list, in the web sidebar the search box filters saved sessions (local or remote), and the server exposes the same search through `GET /api/sessions?q=<query>` (combinable with `cwd=...`). Searching reads the full session files so message contents are matched, not just titles.

If no credentials are configured, interactive mode falls back to `mock/echo` with a notice. One-shot `run` fails with instructions instead (use `--model mock/echo` to try it offline).

## Providers and models

Models are referenced as `provider/model`. Built-in provider presets:

| Provider id | API type | API key env | Default model |
| --- | --- | --- | --- |
| `anthropic` | Anthropic Messages | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5-20250929` |
| `openai` | OpenAI Chat Completions | `OPENAI_API_KEY` | `gpt-4.1` |
| `openrouter` | OpenAI-compatible | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4.5` |
| `deepseek` | OpenAI-compatible | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `groq` | OpenAI-compatible | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| `mistral` | OpenAI-compatible | `MISTRAL_API_KEY` | `mistral-large-latest` |
| `xai` | OpenAI-compatible | `XAI_API_KEY` | `grok-4` |
| `ollama` | OpenAI-compatible (local) | optional (`OLLAMA_HOST` supported) | `llama3.2` |
| `mock` | Offline echo provider | none | `echo` |

Model lists in presets are suggestions — any model ID accepted by the upstream API works with `--model provider/model`. The model ID sent to the provider is the part after the first `/` (so `openrouter/anthropic/claude-sonnet-4.5` uses provider `openrouter` and model `anthropic/claude-sonnet-4.5`).

Custom endpoints can be added in config under `provider.<id>` with `type: "openai" | "anthropic" | "mock"`, `baseURL`, `apiKey` (supports `${ENV_VAR}` expansion), `apiKeyEnv`, `headers`, `models`, `defaultModel`, and `enabled`. For `type: "openai"` FreeCode calls `<baseURL>/chat/completions` (so include `/v1` when the server expects it); for `type: "anthropic"` it calls `<baseURL>/v1/messages` (so the base URL is the origin, without `/v1`). When no model is explicitly set, FreeCode picks: `config.model` → `FREECODE_MODEL` → an explicitly configured provider with a default model and available key → the first built-in provider whose API key env var is set (in the order above) → `ollama/<default>` if `OLLAMA_HOST` is set.

Check what is ready and which model is the default:

```bash
freecode models
freecode models --json
```

## Configuration

**Files and merge order** (later overrides earlier; objects are deep-merged, `instructions` arrays are unioned):

1. Global config: `$FREECODE_CONFIG_DIR/config.json`, or `$XDG_CONFIG_HOME/freecode/config.json`, or `~/.config/freecode/config.json`.
2. Project config: the nearest `freecode.json` found by walking up from the current directory.
3. Explicit config: `--config <path>` or `FREECODE_CONFIG` replaces both of the above.

`freecode config` shows the effective configuration (API keys, server tokens, and MCP `headers`/`env` values redacted as `***`); `freecode config path` prints the resolved config/data directories.

See [`freecode.example.json`](./freecode.example.json) for a complete example. Supported fields:

| Field | Description |
| --- | --- |
| `model` | Default model ref (`provider/model`) |
| `smallModel` | Optional model ref (`provider/model`) used to generate concise titles for new sessions and compaction summaries (see [Automatic session titles](#automatic-session-titles) and [Context compaction](#context-compaction)) |
| `provider` | Map of provider id → `{ type, baseURL, apiKey, apiKeyEnv, headers, models, defaultModel, enabled }` |
| `permission` | Map of permission kind or tool name → `"allow" \| "ask" \| "deny"` |
| `instructions` | Extra instruction files or glob patterns to include in the system prompt |
| `agent.maxSteps` | Maximum agent loop steps (default 40 in CLI/server; browser local mode uses 24) |
| `agent.maxTokens` | `max_tokens` sent to providers |
| `agent.compactThreshold` | Estimated prompt-token threshold for automatic context compaction (default `50000`; `0` disables automatic compaction) |
| `agent.compactKeepTokens` | Estimated tokens of recent conversation kept verbatim after compaction (default `4000`, capped at half the threshold) |
| `agent.systemPrompt` | Extra system prompt text appended to the built-in prompt |
| `autoApprove` | Auto-approve `ask` permissions (same as `--auto` / `FREECODE_AUTO=1`) |
| `mcp` | Map of MCP server name → `{ type, command, args, env, url, headers, enabled }` (see [MCP servers](#mcp-servers)) |
| `server` | `{ host, port, cors, token }` defaults for `freecode serve` |

`smallModel` normally points at a faster/cheaper model (for example `anthropic/claude-3-5-haiku-20241022` or `openai/gpt-4.1-mini`). If it is misconfigured (unknown provider or missing API key), FreeCode prints a warning and falls back to the prompt-derived session title and the session's main model for compaction summaries.

**Environment variables:** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `OLLAMA_API_KEY`, `OLLAMA_HOST`, `FREECODE_MODEL`, `FREECODE_AUTO`, `FREECODE_CONFIG`, `FREECODE_CONFIG_DIR`, `FREECODE_DATA_DIR`, `FREECODE_SERVER_TOKEN`, `FREECODE_HOST`, `FREECODE_PORT`, `FREECODE_CORS`, `FREECODE_SHELL`.

**Instruction files** — FreeCode builds the system prompt from:

- `<config dir>/AGENTS.md` (global instructions),
- every `AGENTS.md` (and distinct `CLAUDE.md`) from the filesystem root down to the workspace directory,
- files or globs listed in `instructions` (missing explicit files are an error; globs are capped at 25 files).

**Data directory** — sessions are stored as JSON in `<data dir>/sessions/` where the data dir is `$FREECODE_DATA_DIR`, `$XDG_DATA_HOME/freecode`, or `~/.local/share/freecode`.

### Automatic session titles

New sessions start with a title derived from the first prompt. When `smallModel` is configured, FreeCode also asks that model (with no tools and a 64-token cap) for a concise title of at most 6 words after the first run, then saves it before emitting the final `done` event — so CLI output, the server API, and the web UI's session list all see the generated title. The request has a 10 s timeout; failures, timeouts, and aborts leave the derived title in place and never fail the run. Explicit titles (for example `POST /api/sessions` with `title`) are never overwritten, and follow-up prompts in an existing session never regenerate the title. Browser local mode exposes the same feature as **Title model** in Settings (a model ID on the same configured provider).

### Context compaction

Before each provider step, FreeCode roughly estimates the prompt size (characters ÷ 4 for the system prompt, messages, tool arguments, and tool schemas). When the estimate exceeds `agent.compactThreshold` (default `50000` tokens; set `0` to disable automatic compaction), it summarizes older whole user turns into a single `[Conversation summary]` message and keeps recent turns verbatim within `agent.compactKeepTokens` (default `4000`, always capped at half the threshold). Compaction only splits at user-turn boundaries — the latest user turn and its tool-call/tool-result pairs are kept intact. The summary request uses `smallModel` when configured (otherwise the session's model), has no tools, caps output at 1200 tokens, and has a 30 s timeout. If summarizing fails, times out, or is aborted, the history is left untouched and the run continues (or stops on abort) without failing because of compaction. Successful automatic compaction saves the session first and emits a `compaction` event (`removedMessages`, `keptMessages`, `summary`).

Manual compaction is available in interactive mode with `/compact`, from the CLI with `freecode sessions compact <id>` (add `--json` for machine-readable output), through `POST /api/sessions/:id/compact`, and in the web UI with the **Compact context** button in the composer. Manual compaction always summarizes at least the oldest real user turn, even when the whole conversation still fits within the keep budget; sessions with only one user turn have nothing older to summarize. In the web UI, summaries are shown as a collapsible **Conversation summary** block and older messages are replaced on the next render/load.

## Tools and permissions

| Tool | Permission kind | Notes |
| --- | --- | --- |
| `read` | `read` | Read a text file, optionally a line range; binary files are rejected |
| `write` | `edit` | Create or overwrite a file (creates parent directories) |
| `edit` | `edit` | Exact string replacement in an existing file |
| `glob` | `read` | Find files by glob pattern |
| `grep` | `read` | Search file contents by regular expression |
| `webfetch` | `webfetch` | Fetch an HTTP(S) URL and convert HTML to text |
| `bash` | `bash` | Run a shell command in the workspace (Node CLI/server only, not browser local mode) |
| `mcp_<server>_<tool>` | `mcp` | Tools discovered from configured MCP servers (Node CLI/server only) |
| `task` | `task` | Delegate a self-contained subtask to a subagent with fresh context (Node and browser local mode) |

Workspace file tools operate on logical POSIX paths rooted at `/` for the workspace directory (`src/core/path.ts`); the Node filesystem adapter rejects paths and symlinks that escape the workspace root. The `bash` tool runs in the workspace directory with your user's full privileges and is **not sandboxed** — use permissions and plan mode deliberately. On Unix it uses bash/sh, on Windows `cmd` (override with `FREECODE_SHELL`), and it kills the process tree on timeout (default 120 s, max 600 s) or abort.

`task` runs a nested agent loop in a fresh, unsaved session with the same provider, model, and workspace tools (minus `task` itself, so subagents cannot spawn further subagents). The subagent inherits the parent's permissions, auto-approve state, plan mode, approver, and abort signal; its intermediate messages stay out of the parent session, and only a compact report (with tool-call count and step-limit/error status) is returned as the tool result. The child defaults to 16 steps and its report is capped at 40,000 characters.

Default permissions are `read: allow` and `edit`, `bash`, `webfetch`, `mcp`, `task`: `ask`. A rule can target a kind or a specific tool name (`"write": "deny"`, `"mcp_github_search": "allow"`, `"task": "deny"`). `--auto` turns `ask` into `allow` but never overrides `deny`. `--plan` denies `edit`, `bash`, and `mcp` outright, even with `--auto`; `task` itself remains available in plan mode, but the subagent inherits plan mode so its edits, shell commands, and MCP calls are blocked too.

## MCP servers

FreeCode can connect to [Model Context Protocol](https://modelcontextprotocol.io) servers and register their tools as `mcp_<server>_<tool>` (for example `mcp_filesystem_read_file`). Each discovered tool advertises the server's JSON Schema and uses the `mcp` permission kind: the default is `ask` (denied in non-interactive runs unless `--auto` is passed), and `--plan` blocks all MCP tools. MCP support is available in the Node CLI, interactive mode, and server; browser local mode has no MCP client.

Configure servers under `mcp` in `freecode.json` (or the global config):

```json
{
  "mcp": {
    "filesystem": {
      "type": "local",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"],
      "env": { "MCP_LOG_LEVEL": "info" }
    },
    "docs": {
      "type": "remote",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    },
    "disabled-server": {
      "command": "node",
      "args": ["server.js"],
      "enabled": false
    }
  }
}
```

- **`local` (stdio)** — `command` is a program name/path or an array `[program, ...initialArgs]` (an array keeps paths with spaces intact); `args` are appended; `env` is merged over the current environment; the server runs in the workspace directory. `${VAR}` references in `command`, `args`, `env`, `url`, and `headers` are expanded from the environment. On Windows local servers are launched through the shell so `npx`/`.cmd` shims work. Servers are shut down gracefully on EOF first, then their process group is terminated.
- **`remote` (Streamable HTTP)** — FreeCode sends JSON-RPC requests via HTTP `POST` (`Accept: application/json, text/event-stream`), handles JSON and SSE responses, tracks the `mcp-session-id` header, and sends `DELETE` when closing. `type` may be omitted when `url` is present.
- **`enabled: false`** skips a server without deleting its config.

At startup FreeCode performs the MCP `initialize` handshake (20 s timeout), lists tools (following pagination), and adds them to the tool registry. A server that is missing, crashes, returns an error, or times out produces a non-fatal warning on stderr (`Warning: MCP server "<name>" unavailable: ...`) and never blocks the agent or other servers. `GET /api/tools` and `GET /api/info` (`features.mcp` = number of enabled servers) reflect configured MCP tools. Server-initiated requests (such as sampling) are declined with a JSON-RPC "method not supported" error.

## Web UI / PWA (desktop, Android, iOS)

```bash
freecode serve                          # http://127.0.0.1:4096
freecode serve --host 0.0.0.0 --port 4096 --token secret
```

Open the printed URL in a browser. The app is a mobile-first PWA with an install button (available when the browser reports installability), offline app-shell caching via a service worker, dark/light theme support, and safe-area handling for notched phones.

Two workspace modes:

- **Remote server** — connects to a `freecode serve` instance and uses its tools, including `bash`, in the server's workspace. When the page is served by a FreeCode server, the first run auto-detects and connects to it. Set a token in Settings if the server requires one, or open `/?server=http://host:4096&token=secret`. Ask-permission tools are denied unless **Auto-approve** is enabled (there is no interactive approval prompt in remote mode).
- **Local browser** — the agent runs entirely in the browser against a private virtual workspace stored in `localStorage` (`freecode.workspace.v1`). File tools (`read`, `write`, `edit`, `glob`, `grep`) and `webfetch` work; `bash` is unavailable. Provider requests go directly from the browser to the provider, so the provider must allow CORS requests (Ollama: set `OLLAMA_ORIGINS=*`; OpenAI-compatible local servers such as LM Studio/vLLM usually support CORS). With the bundled `mock/echo` provider this works fully offline. Set **Title model** in Settings to generate session titles (and compaction summaries) with a smaller model on the same provider.

URL parameters: `?mode=local` or `?mode=remote` force a mode, and `?server=<url>&token=<token>` pre-configures a remote connection. The sidebar search box filters sessions from the local store or the remote server; clearing it restores the full list. The **Compact context** button in the composer summarizes older turns for the active session in either mode (local sessions are saved in `localStorage`; remote sessions are compacted through the server API). Settings, API keys, sessions (`freecode.session.*`), and the virtual workspace are stored only in the browser's `localStorage`; **Settings → Clear local data** erases them. Local mode is limited by the browser's `localStorage` quota (a few MB), so it is best for small projects and experiments.

**Installing as an app.** On Android/Chrome, iOS/Safari, and desktop Chrome/Edge, use the browser's *Install app* / *Add to Home Screen* action. Service workers and installability require a secure context: `http://localhost` and `http://127.0.0.1` are treated as secure, but a LAN address such as `http://192.168.1.10:4096` is not. To use the PWA over a LAN or the internet, put the server behind HTTPS (for example a Caddy or nginx reverse proxy with a TLS certificate) and forward to `127.0.0.1:4096`. In plain HTTP on a LAN the web UI still works in the browser tab; it just cannot register the service worker.

### Server API

All endpoints except `/health` and the static web app require `Authorization: Bearer <token>` when a token is configured. Errors are JSON `{ "error": "..." }`.

| Method & path | Description |
| --- | --- |
| `GET /health` | Unauthenticated health check `{ status, name, version }` |
| `GET /api/info` | Server name/version, workspace `cwd`, default model, model options, `features` (`web`, `streaming`, `compaction`, `mcp` enabled server count) |
| `GET /api/models` | Model options with availability and default marker |
| `GET /api/tools` | Tool definitions exposed to the model (including `task` and connected MCP tools) |
| `GET /api/sessions[?cwd=...&q=...]` | Session summaries (newest first); `cwd` filters by workspace, `q` searches metadata and message/tool contents |
| `POST /api/sessions` | Create a session: `{ title?, model?, cwd? }` (`cwd` must exist) |
| `GET /api/sessions/:id` | Load a full session |
| `DELETE /api/sessions/:id` | Delete a session |
| `POST /api/sessions/:id/prompt` | Run the agent: `{ prompt, model?, auto?, plan?, stream? }` |
| `POST /api/sessions/:id/compact` | Summarize older turns in a saved session and persist the result (returns `{ session, compacted, removedMessages, keptMessages }`; `409` while a prompt is running) |

`POST .../prompt` streams Server-Sent Events by default (`event: <type>` + `data: <AgentEvent JSON>`), with `?stream=false` or `"stream": false` returning `{ session, finalText, stoppedReason }` instead. Only one prompt may run per session at a time (a concurrent request returns `409`); aborting the HTTP request aborts the agent run. `--cors` adds permissive CORS headers (`*`) for browser clients on other origins; combine it with `--token` on untrusted networks.

## Platform guide

### Linux, macOS, Windows

Install Node.js 20+ (22.6+ to run from source), run `npm install && npm run build`, and use `node bin/freecode.js` (or `npm link`). On Unix the `bash` tool prefers `$FREECODE_SHELL`, `/bin/bash`, `$PREFIX/bin/bash` (Termux), `/usr/bin/bash`, `/system/bin/sh`, then `/bin/sh`. On Windows it runs commands through `cmd` and terminates process trees with `taskkill`. Workspace paths are translated between POSIX logical paths and native filesystem paths, so configuration and tools behave the same on all platforms.

### Android

- **Terminal (Termux):** install Node.js and git (`pkg install nodejs-lts git`), clone the repository, run `npm install && npm run build`, then `node bin/freecode.js` as usual. Termux exposes `$PREFIX/bin/bash`, which the `bash` tool detects automatically. Run `freecode serve --host 0.0.0.0 --token <secret>` to use the same machine as a server.
- **Web app / PWA:** open the server URL in Chrome (from the phone itself or from a computer on the LAN with HTTPS) and choose *Install app* / *Add to Home screen*. Local browser mode works standalone for small projects and the offline demo model.

### iOS and iPadOS

Node.js cannot run on iOS, so use the web app/PWA in Safari (or Chrome/Edge on iOS) and *Share → Add to Home Screen*:

- **Local browser mode** — runs entirely in the browser with the virtual workspace and your chosen provider (with CORS enabled) or the offline mock model.
- **Remote server mode** — connect to `freecode serve` running on a computer, a Termux phone, or a server you control. For service-worker offline support and a full-screen standalone PWA on iOS, serve the web app over HTTPS (reverse proxy) rather than plain HTTP on a LAN address.

### Security notes

- FreeCode is a coding agent: anyone who can send prompts to a server can read and modify files in its workspace, run shell commands, and make network requests with the server's privileges. Treat the server token like an SSH key.
- `freecode serve` binds to `127.0.0.1` by default. Use `--host 0.0.0.0` only with `--token` (or `FREECODE_SERVER_TOKEN`) on networks you trust, and prefer HTTPS in front of it for remote access.
- Browser local mode stores provider API keys and conversation data in `localStorage`; anyone with access to that browser profile (or a script injected into the page) can read them. Clear local data when using shared devices.
- `webfetch` lets the model make outbound HTTP requests from the machine running the agent.
- MCP servers run with your user's privileges. Local servers are arbitrary programs launched whenever a Node agent runtime is created (`run`, interactive sessions, `serve` prompts, and `/api/tools`; `freecode models`, `config`, and `sessions` do not start them), and remote servers receive whatever headers you configure. Only enable servers you trust; MCP tool calls still respect `mcp` permissions and plan mode.

## Development

```bash
npm install              # install dev dependencies
npm run dev -- --model mock/echo "hi"   # run the CLI directly from TypeScript sources
npm run typecheck        # npx tsc --noEmit (src + test)
npm run build            # tsc -p tsconfig.build.json + esbuild web bundle into dist/web
npm test                 # node --test on test/*.test.ts (137 tests)
npm run test:coverage    # Node's built-in coverage reporter
npm run smoke:web        # headless Chrome end-to-end check of the web UI/PWA
```

Run a single test file or test case:

```bash
node --test --test-reporter=spec test/agent.test.ts
node --test --test-name-pattern="prints version" test/cli.test.ts
```

`npm run smoke:web` requires `npm run build` first and a local Chrome/Chromium (auto-detected; set `CHROME_PATH` to override). It starts a real `freecode serve` process, drives headless Chrome over the DevTools Protocol (no Playwright/Puppeteer dependency), and exercises remote auto-detection, streaming prompts, session replay, local browser mode, manual context compaction, the virtual file editor, settings validation, a custom OpenAI-compatible provider, aborting a stalled stream, mode switching mid-run, and mobile layouts at 390 px and 320 px. Screenshots are written to `<tmp>/freecode-smoke-shots` (override with `SMOKE_SHOTS`).

Source layout:

```
src/core/      Environment-agnostic agent: paths, glob, SSE, providers, tools, VFS, permissions, config, agent loop
src/node/      Node CLI, interactive REPL, HTTP/SSE server, real filesystem adapter, bash tool, MCP client, config/instructions/session stores
src/web/       Browser client: settings, localStorage stores, virtual workspace, local agent, remote API client, DOM UI
static/        index.html, styles.css, app icons, manifest, service worker (copied to dist/web by the build)
scripts/       build-web.mjs (esbuild bundle + copy static), smoke-web.mjs (headless Chrome smoke test), make-icons.py
test/          Node test runner suites (unit, HTTP/SSE server e2e, CLI subprocess, MCP fake servers, web helpers); fixtures/ holds test-only MCP server scripts
```

### Not yet implemented

- LSP diagnostics, image/multimodal input, and provider-side model discovery (`freecode models` uses built-in presets plus configured `models`/`defaultModel`).
- MCP resources/prompts and server-initiated requests (sampling, roots, elicitation) — only MCP tools are supported, and incoming server requests are declined.
- Native iOS/Android apps — mobile support is the PWA (local browser mode) plus the Node CLI/server on Android via Termux.

## License

FreeCode is licensed under the [GNU Affero General Public License v3.0 or later](./LICENSE) (AGPL-3.0-or-later). All dependencies are dev-only and permissively licensed (TypeScript Apache-2.0, `@types/node` MIT, esbuild MIT), and the project has no runtime dependencies.
