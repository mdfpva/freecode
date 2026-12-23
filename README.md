# FreeCode

A free, open-source (AGPL-3.0), OpenCode-like AI coding agent that runs in the terminal, in the browser as an installable PWA, and on Android and iOS.

- **Zero runtime dependencies** — built only on Node.js built-ins. The only dev dependencies are TypeScript, `@types/node`, esbuild, and postject (for native single-executable builds).
- **Guided setup and OpenRouter-friendly catalogs** — `freecode init` walks through provider, API key, live model catalog, small model, and auto-approve choices (or use flags for scripts). `freecode models --refresh [--provider <id>] [--free]` and the web **Model catalog** controls fetch live `/models` catalogs with context lengths, pricing, and `:free` filtering. OpenRouter is listed first and its public catalog works even before you paste a key.
- **Works everywhere, ships anywhere** — Linux, macOS, and Windows terminals; a mobile-first web app / PWA for Android, iOS, and desktop; a single-file `dist/freecode-lite.mjs` with the web UI embedded; a native single executable via Node SEA (`npm run build:sea`); and a signed Android WebView APK (`npm run build:apk`). Local browser mode works offline with the built-in demo model.
- **Your choice of model** — OpenRouter, Anthropic, OpenAI, DeepSeek, Groq, Mistral, xAI, Ollama, any OpenAI- or Anthropic-compatible endpoint, or the offline `mock/echo` demo provider.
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
| Single-file lite bundle (`dist/freecode-lite.mjs`) | Node.js 20 or newer (one file with the PWA embedded) |
| Native single executable (`npm run build:sea`) | Node.js 20+ on the build machine; the binary runs without Node on the same OS/architecture/Node major version |
| Android APK (`npm run build:apk`) | Java 17+ and Android SDK build-tools + a platform (or `--bootstrap-sdk` with network and `unzip`/`tar`) |
| Running from source (`npm run dev`, `npm test`) | Node.js 22.6+ (developed and tested on Node 22.23.5) |
| Browser UI / PWA | Any modern browser (Chrome, Edge, Firefox, Safari 16.4+) |
| Web smoke test (`npm run smoke:web`) | Chrome or Chromium (set `CHROME_PATH` if it is not auto-detected) |

## Quick start

```bash
npm install
npm run build            # compiles dist/ and bundles the web UI into dist/web/

# Guided setup: pick a provider, paste a key, browse the live model catalog
node bin/freecode.js init

# Offline demo — no API key needed
node bin/freecode.js run --model mock/echo "hello"

# Interactive terminal session
node bin/freecode.js

# HTTP API + web UI / PWA
node bin/freecode.js serve
```

`freecode init` writes the provider, model, optional small model, and auto-approve choice to the global config (or `./freecode.json` with `--project`). Use `--provider`, `--api-key`, `--base-url`, `--model`, `--small-model`, and `--auto` to skip prompts in scripts. In interactive setup, providers with a key-creation page (including DeepSeek) offer to open that page in your browser before asking you to paste the key. The provider's dashboard does not expose existing API keys to FreeCode; create/copy the key there and paste it back. OpenRouter additionally supports the OAuth flow that can create and return a key directly. To explore OpenRouter's live catalog and keep only free models:

```bash
node bin/freecode.js models --refresh --provider openrouter --free
# or let the wizard fetch it for you (the public catalog works before you paste a key):
node bin/freecode.js init --provider openrouter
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
freecode init [options]               Guided provider/model setup (writes config)
freecode run [options] [prompt...]    Run one-shot (reads stdin if piped)
freecode sessions [list|search|show|compact|delete]  Manage saved sessions
freecode models [--json]              List models and provider readiness
freecode models --refresh [--provider <id>] [--free]  Fetch live provider catalogs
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

`init` options: `--provider <id>` (`openrouter`, `anthropic`, `openai`, `deepseek`, `groq`, `mistral`, `xai`, `ollama`, `custom-openai`, `custom-anthropic`, or `mock`), `--api-key <key>`, `--base-url <url>`, `--model <provider/model>` (or a bare ID for the chosen provider), `--small-model <model>`, `--project` (write `./freecode.json` instead of the global config), `--auto`, `--login` (OpenRouter OAuth), `--manual` (headless OAuth code entry), `--no-browser` (OAuth callback without launching a browser), and `--config <path>`. Flags skip the matching questions; with a provider plus `--model` (or `--provider mock`) setup runs non-interactively. Custom/OpenAI/Anthropic presets and `OPENROUTER_API_KEY` etc. are validated before writing, the config is written with mode `0600` on POSIX, and the API key is never echoed in output. Existing unrelated config fields are preserved.

Browser sign-in and multiple accounts:

- `freecode auth login openrouter [--label name] [--manual|--no-browser]` uses OpenRouter's OAuth PKCE flow, receives a user-owned API key, and adds it to the provider account pool. `freecode init --provider openrouter --login [--manual]` offers the same flow during guided setup. Loopback callback sign-in opens a browser automatically; `--manual` is for headless/remote terminals and prints the authorization URL for copy/paste of the code or redirect URL.
- `freecode auth add <provider> --api-key <key> [--label name] [--project|--config <path>]` and `--api-key-env <VAR>` add primary/backup credentials. Literal keys are stored in config mode `0600` on POSIX; env references keep the key out of the config file.
- `freecode auth list [provider] [--json]` shows masked account keys, labels, sources, and env names. `freecode auth remove <provider> <index|label>` removes one stored account.
- Browser/PWA Settings has **Sign in with OpenRouter** plus an **Additional API keys** field (one key per line). Keys are kept in browser `localStorage`; the primary key and extra keys for the same provider form a key pool.
- On HTTP 401/402/429 or clear quota/billing/auth wording, the provider wrapper switches to the next account before emitting a stream event. 429 accounts cool down for 60 seconds; exhausted/invalid accounts are skipped for the run. The original request and full conversation context are retried verbatim, so switching accounts does not restart or compact away user context. The active key-pool provider is reused across main, title, compaction, and subagent calls for the same provider.


`models` options: `--json`, `--refresh` (fetch live catalogs), `--provider <id>` (query one provider, including a public catalog with no key such as OpenRouter), and `--free` (keep only models marked free).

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

### Guided setup and live model catalogs

- **`freecode init`** is the configuration assistant. It lists providers (OpenRouter first, then Anthropic, OpenAI, DeepSeek, Groq, Mistral, xAI, Ollama, custom OpenAI/Anthropic-compatible endpoints, and the offline mock), prints API key links, optionally fetches the provider's live model catalog, lets you filter or pick a model, and asks for an optional small model and auto-approve default. It writes/updates the global config or `./freecode.json` (`--project`) with mode `0600`.
- **`freecode models --refresh [--provider <id>] [--free] [--json]`** fetches live model lists: OpenAI-compatible and OpenRouter providers use `<baseURL>/models`; Anthropic uses `<baseURL>/v1/models?limit=1000`. OpenRouter's public catalog works even without an API key. Discovered entries carry names, context lengths, USD per-million-token prices (from OpenRouter's per-token pricing), and a `free` flag for `:free` IDs or zero-priced models. Without `--provider`, only providers with a key or an explicit config entry are queried; `--provider <id>` queries that provider explicitly (even without credentials). Failures and timeouts become warnings rather than aborting the whole listing. Raw non-OpenRouter providers typically return just IDs.
- **Web UI** settings have the same assistant workflow: **Fetch models** (openrouter is the default first choice), a **Free only** checkbox, a text filter, and a picker with metadata that fills the model field. In remote mode, **Refresh server models** asks the server to fetch live catalogs for its configured providers and lets you filter the returned list.
- The catalog is a convenience, not a restriction: any model ID the upstream API accepts can still be typed as `provider/model`.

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
| `provider` | Map of provider id → `{ type, baseURL, apiKey, apiKeyEnv, accounts, headers, models, defaultModel, enabled }`; `accounts` is an array of `{ label, apiKey, apiKeyEnv }` entries for the same provider |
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

- **Remote server** — connects to a `freecode serve` instance and uses its tools, including `bash`, in the server's workspace. When the page is served by a FreeCode server, the first run auto-detects and connects to it. Set a token in Settings if the server requires one, or open `/?server=http://host:4096&token=secret`. Ask-permission tools are denied unless **Auto-approve** is enabled (there is no interactive approval prompt in remote mode). **Refresh server models** in Settings fetches live catalogs for the server's configured providers (with a **Free only** filter); this requires the server to have network access to those providers.
- **Local browser** — the agent runs entirely in the browser against a private virtual workspace stored in `localStorage` (`freecode.workspace.v1`). File tools (`read`, `write`, `edit`, `glob`, `grep`) and `webfetch` work; `bash` is unavailable. Provider requests go directly from the browser to the provider, so the provider must allow CORS requests (OpenRouter does; Ollama needs `OLLAMA_ORIGINS=*`; OpenAI-compatible local servers such as LM Studio/vLLM usually support CORS). **Fetch models** in Settings uses the selected provider endpoint with the key currently typed in the form; OpenRouter's public catalog loads even before a key is entered. Tick **Free only** and use the filter box to find a model, then pick it to fill the model field. With the bundled `mock/echo` provider this works fully offline. Set **Title model** in Settings to generate session titles (and compaction summaries) with a smaller model on the same provider.

URL parameters: `?mode=local` or `?mode=remote` force a mode, and `?server=<url>&token=<token>` pre-configures a remote connection. The sidebar search box filters sessions from the local store or the remote server; clearing it restores the full list. The **Compact context** button in the composer summarizes older turns for the active session in either mode (local sessions are saved in `localStorage`; remote sessions are compacted through the server API). Settings, API keys, sessions (`freecode.session.*`), and the virtual workspace are stored only in the browser's `localStorage`; **Settings → Clear local data** erases them. Local mode is limited by the browser's `localStorage` quota (a few MB), so it is best for small projects and experiments.

**Installing as an app.** On Android/Chrome, iOS/Safari, and desktop Chrome/Edge, use the browser's *Install app* / *Add to Home Screen* action. Service workers and installability require a secure context: `http://localhost` and `http://127.0.0.1` are treated as secure, but a LAN address such as `http://192.168.1.10:4096` is not. To use the PWA over a LAN or the internet, put the server behind HTTPS (for example a Caddy or nginx reverse proxy with a TLS certificate) and forward to `127.0.0.1:4096`. In plain HTTP on a LAN the web UI still works in the browser tab; it just cannot register the service worker.

### Server API

All endpoints except `/health` and the static web app require `Authorization: Bearer <token>` when a token is configured. Errors are JSON `{ "error": "..." }`.

| Method & path | Description |
| --- | --- |
| `GET /health` | Unauthenticated health check `{ status, name, version }` |
| `GET /api/info` | Server name/version, workspace `cwd`, default model, model options, `features` (`web`, `streaming`, `compaction`, `modelDiscovery`, `mcp` enabled server count) |
| `GET /api/models[?refresh=1&provider=<id>&free=1]` | Model options with availability, default marker, `source` (`preset`/`custom`/`discovered`), and optional discovered `name`, `contextLength`, `promptPricePerMillion`, `completionPricePerMillion`, `free`. With `refresh=1`, fetches live catalogs and returns `{ models, warnings, refreshed: true, provider, freeOnly }` (`400` for unknown provider config) |
| `GET /api/tools` | Tool definitions exposed to the model (including `task` and connected MCP tools) |
| `GET /api/sessions[?cwd=...&q=...]` | Session summaries (newest first); `cwd` filters by workspace, `q` searches metadata and message/tool contents |
| `POST /api/sessions` | Create a session: `{ title?, model?, cwd? }` (`cwd` must exist) |
| `GET /api/sessions/:id` | Load a full session |
| `DELETE /api/sessions/:id` | Delete a session |
| `POST /api/sessions/:id/prompt` | Run the agent: `{ prompt, model?, auto?, plan?, stream? }` |
| `POST /api/sessions/:id/compact` | Summarize older turns in a saved session and persist the result (returns `{ session, compacted, removedMessages, keptMessages }`; `409` while a prompt is running) |

`POST .../prompt` streams Server-Sent Events by default (`event: <type>` + `data: <AgentEvent JSON>`), with `?stream=false` or `"stream": false` returning `{ session, finalText, stoppedReason }` instead. Only one prompt may run per session at a time (a concurrent request returns `409`); aborting the HTTP request aborts the agent run. `--cors` adds permissive CORS headers (`*`) for browser clients on other origins; combine it with `--token` on untrusted networks. `GET /api/models?refresh=1` queries the server's configured/credentialed providers (or the explicit `provider` id, even without a key), filters with `free=1`, and reports per-provider failures in `warnings` without failing the request.

## Platform guide

### Single-file lite bundle, native binary, and APK

Three optional packaging commands turn FreeCode into something easier to copy to another machine or phone. All three run `scripts/build-web.mjs` first so the latest PWA is included.

```bash
npm run build:lite       # dist/freecode-lite.mjs — one JS file with the web UI embedded
npm run build:sea        # dist/freecode (freecode.exe on Windows) — native Node SEA binary
npm run build:apk        # dist/freecode.apk — signed Android WebView APK
```

- **Lite bundle** — a single executable `.mjs` script bundling the CLI, agent, server, and embedded web assets (base64 inside the module). Copy it anywhere with Node.js 20+ and run `node freecode-lite.mjs serve` or `node freecode-lite.mjs run "hello"`; the web UI/PWA is served from the embedded copy with no `dist/` directory needed. Build to a custom path with `node scripts/build-lite.mjs --out /path/freecode.mjs`.
- **Native single executable (SEA)** — builds a native binary with Node's Single Executable Application support and injects the bundled CJS + embedded web assets using `postject`. It needs no Node installation at runtime, but the binary is specific to the OS/architecture and Node major version it was built on (and is roughly Node's binary size, ~120 MB). Linux and macOS builds work out of the box (on macOS the script removes the existing signature before injecting); Windows works from a matching Windows build environment. Need a smaller download? Use the lite bundle or APK.
- **Android APK** — see [Android](#android). `--bootstrap-sdk` downloads Android command-line tools, accepts licenses, and installs build-tools 35.0.0 + platform android-35 into an SDK directory when no SDK is found (`FREECODE_ANDROID_SDK` / `ANDROID_HOME` / `ANDROID_SDK_ROOT`), then builds and signs the APK with Java 17+. Pass `--keystore <file> --key-alias <alias> --ks-pass <pass> --key-pass <pass>` for your own signing key; without them a debug keystore is created at `~/.android/debug.keystore` (password `android`, alias `androiddebugkey`). Custom output with `--out <file>`. Use a proper release keystore (not the debug key) if distributing the APK.

### Linux, macOS, Windows

Install Node.js 20+ (22.6+ to run from source), run `npm install && npm run build`, and use `node bin/freecode.js` (or `npm link`). On Unix the `bash` tool prefers `$FREECODE_SHELL`, `/bin/bash`, `$PREFIX/bin/bash` (Termux), `/usr/bin/bash`, `/system/bin/sh`, then `/bin/sh`. On Windows it runs commands through `cmd` and terminates process trees with `taskkill`. Workspace paths are translated between POSIX logical paths and native filesystem paths, so configuration and tools behave the same on all platforms.

### Android

- **Termux (terminal):** install Node.js and git (`pkg install nodejs-lts git`), clone the repository, run `npm install && npm run build`, then `node bin/freecode.js` as usual. Or copy just the prebuilt single-file `dist/freecode-lite.mjs` to the phone and run `node freecode-lite.mjs init` / `node freecode-lite.mjs serve` without a checkout. Termux exposes `$PREFIX/bin/bash`, which the bash tool detects automatically. Run `freecode serve --host 0.0.0.0 --token <secret>` to use the same machine as a server (the built-in Node SEA binary is built for desktop OSes and is not an Android/Bionic executable).
- **Web app / PWA:** run `freecode serve` on the phone (Termux) and open `http://127.0.0.1:4096` in Chrome — localhost is a secure context, so the PWA installs and works offline in local browser mode. Or open a server on your computer/phone from another device and choose *Install app* / *Add to Home screen*; for a LAN address use HTTPS if you need service-worker offline caching.
- **Android APK:** `npm run build:apk` (on Linux/macOS/Windows with Java 17+ and an Android SDK, or `node scripts/build-apk.mjs --bootstrap-sdk` to download the SDK first) produces a signed `dist/freecode.apk` wrapping the bundled FreeCode PWA in a minimal WebView shell (`android/`). Install it with `adb install -r dist/freecode.apk` or copy the APK to the phone and allow installs from your file manager/browser. Inside the app, the web assets are served from the synthetic HTTPS origin `https://appassets.androidplatform.net/`, so `localStorage` and the service worker behave like a normal web origin. Local browser mode (offline mock model or direct provider requests) works with no server. Remote mode connects to `freecode serve --host 0.0.0.0 --cors --token <secret>` on a computer or Termux phone (the app allows cleartext HTTP for LAN/local endpoints and requests `android.permission.INTERNET`; keep the token secret and prefer HTTPS on untrusted networks). Use `--keystore`/`--key-alias`/`--ks-pass`/`--key-pass` to sign with your own key.

### iOS and iPadOS

Node.js cannot run on iOS, so use the web app/PWA in Safari (or Chrome/Edge on iOS) and *Share → Add to Home Screen*:

- **Local browser mode** — runs entirely in the browser with the virtual workspace and your chosen provider (with CORS enabled) or the offline mock model.
- **Remote server mode** — connect to `freecode serve` running on a computer, a Termux phone, or a server you control. For service-worker offline support and a full-screen standalone PWA on iOS, serve the web app over HTTPS (reverse proxy) rather than plain HTTP on a LAN address.

### Security notes

- FreeCode is a coding agent: anyone who can send prompts to a server can read and modify files in its workspace, run shell commands, and make network requests with the server's privileges. Treat the server token like an SSH key.
- `freecode serve` binds to `127.0.0.1` by default. Use `--host 0.0.0.0` only with `--token` (or `FREECODE_SERVER_TOKEN`) on networks you trust, and prefer HTTPS in front of it for remote access.
- Browser local mode stores provider API keys (including `extraApiKeys`) and conversation data in `localStorage`; anyone with access to that browser profile (or a script injected into the page) can read them. Clear local data when using shared devices. `freecode init` writes API keys into the config file with mode `0600` on POSIX when `--api-key` (or an interactive key) is used; prefer environment variables or `${VAR}` references in shared checkouts, and never commit a config containing a plaintext key.
- Android APKs built by `scripts/build-apk.mjs` request network access and permit cleartext traffic so local/LAN providers and `freecode serve` work; only install APKs signed by a key you trust. The default debug keystore is for local testing only.
- `webfetch` lets the model make outbound HTTP requests from the machine running the agent.
- MCP servers run with your user's privileges. Local servers are arbitrary programs launched whenever a Node agent runtime is created (`run`, interactive sessions, `serve` prompts, and `/api/tools`; `freecode models`, `config`, and `sessions` do not start them), and remote servers receive whatever headers you configure. Only enable servers you trust; MCP tool calls still respect `mcp` permissions and plan mode.

## Development

The root `Makefile` offers standard build cleanup targets:

- `make all` runs `npm install`, then builds the `dist/` JavaScript/web output and native `dist/freecode` SEA executable. It can be run directly after `make sfclean`.
- `make clean` removes generated build/coverage artifacts but preserves configs, including `dist/freecode.json` if one exists.
- `make fclean` also removes `freecode.json`, `dist/freecode.json`, and the default global `config.json`; it deliberately keeps saved sessions. Override `PROJECT_CONFIG`, `DIST_PROJECT_CONFIG`, or `GLOBAL_CONFIG`, and set `EXTRA_CONFIG=/path/to/file` for a custom config created with `--config`. **This removes configuration files even if you edited them manually.**
- `make sfclean` runs `fclean`, removes `node_modules`, `.freecode/`, and the FreeCode data directory (including saved sessions). It preserves source files, Git history, lockfiles, and user `AGENTS.md` files. Run `make all` afterward; it reinstalls dependencies automatically. `DATA_DIR` or `FREECODE_DATA_DIR` selects the data directory; the target refuses to delete `/`, your home directory, or the project directory itself.
- `make re` runs `fclean` followed by `all` in order.

```bash
npm install              # install dev dependencies
npm run dev -- --model mock/echo "hi"   # run the CLI directly from TypeScript sources
npm run typecheck        # npx tsc --noEmit (src + test)
npm run build            # tsc -p tsconfig.build.json + esbuild web bundle into dist/web
npm run build:lite       # single-file dist/freecode-lite.mjs with embedded PWA
npm run build:sea        # native Node SEA binary (dist/freecode[.exe]) via postject
npm run build:apk        # signed Android WebView APK (needs Android SDK; add -- --bootstrap-sdk)
npm test                 # node --test on test/*.test.ts (167 tests across 17 files)
npm run test:coverage    # Node's built-in coverage reporter
npm run smoke:web        # headless Chrome end-to-end check of the web UI/PWA
```

`npm run build:apk` can auto-install its Android SDK dependencies with `node scripts/build-apk.mjs --bootstrap-sdk` (downloads ~150 MB of command-line tools plus build-tools/platform; needs Java 17+, network, and `unzip` or `tar`). `npm test` itself never builds an APK, runs SEA, or touches the network.

Run a single test file or test case:

```bash
node --test --test-reporter=spec test/agent.test.ts
node --test --test-name-pattern="prints version" test/cli.test.ts
```

`npm run smoke:web` requires `npm run build` first and a local Chrome/Chromium (auto-detected; set `CHROME_PATH` to override). It starts a real `freecode serve` process, drives headless Chrome over the DevTools Protocol (no Playwright/Puppeteer dependency), and exercises remote auto-detection, streaming prompts, session replay, local browser mode, manual context compaction, the virtual file editor, settings validation, a custom OpenAI-compatible provider, fetching/filtering/picking from a live model catalog, aborting a stalled stream, mode switching mid-run, and mobile layouts at 390 px and 320 px. Screenshots are written to `<tmp>/freecode-smoke-shots` (override with `SMOKE_SHOTS`).

Source layout:

```
src/core/      Environment-agnostic agent: paths, glob, SSE, providers, tools, VFS, permissions, config, agent loop, model-catalog discovery
src/node/      Node CLI, init wizard, interactive REPL, HTTP/SSE server, embedded-web placeholder, real filesystem adapter, bash tool, MCP client, config/instructions/session stores
src/web/       Browser client: settings, localStorage stores, virtual workspace, local agent, remote API client, DOM UI
static/        index.html, styles.css, app icons, manifest, service worker (copied to dist/web by the build)
android/       Android WebView shell (manifest, MainActivity.java, resources) used by the APK builder
scripts/       build-web.mjs, build-lite.mjs/lite-bundle.mjs, build-sea.mjs, build-apk.mjs, smoke-web.mjs (headless Chrome), make-icons.py
test/          Node test runner suites (unit, HTTP/SSE server e2e, CLI subprocess, model discovery, tooling/APK scripts, MCP fake servers, web helpers); fixtures/ holds test-only MCP server scripts
```

### Not yet implemented

- LSP diagnostics and image/multimodal input.
- MCP resources/prompts and server-initiated requests (sampling, roots, elicitation) — only MCP tools are supported, and incoming server requests are declined.
- Native iOS apps — iOS uses the PWA (local browser mode or remote server); Android has Termux, the PWA, and the WebView APK shell, but no Playwright-style on-device instrumentation or App Store/Play Store packaging.

## License

FreeCode is licensed under the [GNU Affero General Public License v3.0 or later](./LICENSE) (AGPL-3.0-or-later). All dependencies are dev-only and permissively licensed (TypeScript Apache-2.0, `@types/node` MIT, esbuild MIT, postject MIT and its `commander` dependency MIT), and the project has no runtime dependencies.
