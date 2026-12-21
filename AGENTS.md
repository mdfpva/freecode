# AGENTS.md

Guidance for AI coding agents and contributors working in this repository. Keep this file current whenever tooling, architecture, conventions, or non-obvious gotchas change.

## Project

- **Goal:** FreeCode — a free, OpenCode-like AI coding agent built from scratch. It ships a terminal CLI/REPL, an HTTP/SSE server, and an installable mobile-first PWA web UI that works on desktop, Android, and iOS.
- **License:** GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later, see `LICENSE`). Keep all code and dependencies AGPL-compatible. There are **zero runtime dependencies**; dev dependencies (TypeScript, `@types/node`, esbuild) are permissively licensed. Do not add Playwright/Puppeteer or other heavy dependencies — the browser smoke test uses Node built-ins plus the Chrome DevTools Protocol.
- **From scratch:** Use OpenCode and other coding agents as behavioral references only; do not copy their source code.
- **Update rule (standing user request):** whenever it is needed, improve this `AGENTS.md` — especially after adding or renaming commands/scripts, modules, storage keys, conventions, or discovering pitfalls. Update `README.md` and `freecode.example.json` too when user-facing behavior or config changes.

## Verified commands

Verified on Node v22.23.5, npm 10.9.9, TypeScript 7.1.2 (Linux). There is no linter or formatter configured; `npm run typecheck` is the static check.

| Task | Command |
| --- | --- |
| Install dev dependencies | `npm install` |
| Run from source (needs Node 22.6+ for native `.ts` type stripping) | `npm run dev -- --model mock/echo "hello"` or `node src/cli.ts --version` |
| Build (emit `dist/` + bundle web UI into `dist/web/`) | `npm run build` |
| Typecheck (src + test) | `npm run typecheck` (same as `npx tsc --noEmit`) |
| Full test suite (122 tests across 12 files, ~3 s, no network or API keys) | `npm test` |
| Single test file | `node --test --test-reporter=spec test/agent.test.ts` |
| Single test case | `node --test --test-name-pattern="prints version" test/cli.test.ts` |
| Coverage (Node built-in) | `npm run test:coverage` |
| Built CLI | `npm run build && node bin/freecode.js --version` |
| Offline CLI demo | `node bin/freecode.js run --model mock/echo "hello"` |
| Server + PWA | `node bin/freecode.js serve --host 127.0.0.1 --port 4096` |
| Headless-browser UI smoke test | `npm run build && npm run smoke:web` (needs Chrome/Chromium; override with `CHROME_PATH`; screenshots in `<tmp>/freecode-smoke-shots`, override with `SMOKE_SHOTS`) |

Requirements: built CLI/server (`dist/`, `bin/freecode.js`) needs Node 20+; running from source and tests needs Node 22.6+ (Node 22 LTS recommended). Never use `node src/...` in published/`bin` paths — `bin/freecode.js` imports `../dist/cli.js` and must stay executable (`chmod +x`).

## Architecture

```
src/core/      Environment-agnostic, browser-safe agent logic (no node:* imports, no process-global assumptions)
  path.ts        Logical POSIX workspace paths (root "/"); rejects "..", normalizes
  types.ts       Shared types: Tool, ToolContext, ChatMessage, Session, AgentEvent, PermissionConfig...
  config.ts      Config merge, ${ENV} expansion, provider resolution, default model detection, redaction
  models.ts      Built-in PROVIDER_PRESETS (anthropic, openai, openrouter, deepseek, groq, mistral, xai, ollama, mock) + parseModelRef
  permissions.ts Defaults (read allow; edit/bash/webfetch/mcp ask), per-tool/kind rules, autoApprove, planMode
  session.ts     Session creation, ids (ses_<hex16>), titles, summaries
  title.ts       Session title generation: cleanSessionTitle() + generateSessionTitle() (abort/timeout-safe)
  sse.ts         Abort-aware SSE parser (use with request.signal everywhere)
  abort.ts       Abort helpers (createAbortError, throwIfAborted, isAbortError)
  glob.ts        Glob matching for logical paths
  system-prompt.ts  Builds the system prompt (cwd, platform, instructions, custom prompt, tool names, bash flag)
  provider/      OpenAI-compatible and Anthropic streaming clients + mock/echo + error mapping
  tools/         read, write, edit, glob, grep (fs-tools.ts), webfetch, arg helpers, walker, ToolRegistry, task/subagent (subagent.ts)
  virtual-fs.ts  MemoryWorkspaceFs (browser local mode, tests)
  agent.ts       runAgent() loop: streaming, tool execution, permissions, aborts, events, session persistence
src/node/      Node-only runtime (may import node:*)
  cli.ts         Argument parsing + commands: run, interactive, serve, sessions, models, config, version, help
  interactive.ts Readline REPL with slash commands, abort via SIGINT, inline permission prompt
  server.ts      HTTP server: static PWA from dist/web, /health, REST API, SSE prompt streaming, token auth, CORS
  runtime.ts     createNodeRuntime/createNodeTooling: provider + NodeWorkspaceFs + core tools + bash + MCP tools + instructions + system prompt; runtime.close() releases MCP servers
  node-fs.ts     NodeWorkspaceFs: real filesystem adapter for WorkspaceFs, symlink-safe containment
  tools/bash.ts  Cross-platform shell tool (bash/sh on Unix, cmd on Windows, process-tree kill, timeout, output cap)
  mcp.ts         MCP client: stdio transport (newline JSON-RPC, detached process group) + Streamable HTTP transport (JSON/SSE, session id header); initialize, paginated tools/list, tools/call, result formatting, connectMcpServers()
  config.ts      Loads global config, project freecode.json (walks up), or explicit --config/FREECODE_CONFIG; validates
  instructions.ts Loads global AGENTS.md, ancestor AGENTS.md/CLAUDE.md, configured files/globs (64 KB/file cap)
  session-store.ts FileSessionStore: <dataDir>/sessions/<id>.json, id validation
  paths.ts       getHomeDir/getConfigDir/getDataDir/getSessionsDir (env-overridable)
  models.ts      listModelOptions() for CLI/server/API model lists
  ui.ts          Terminal colors and formatting helpers
  src/cli.ts     Process entry point (calls main(), sets exit code)
src/web/       Browser client (bundled by esbuild; DOM + browser APIs only)
  app.ts         All DOM UI logic: chat, markdown renderer, sessions, settings dialog, files panel, PWA install/events
  settings.ts    WebSettings, provider choices, localStorage validation, buildLocalConfig/validateLocalSettings (incl. smallModel → same-provider title model)
  storage.ts     safeStorage wrapper over localStorage with in-memory fallback (private mode/quota)
  browser-store.ts BrowserSessionStore + load/persistBrowserWorkspace
  local-agent.ts runLocalAgent(): core tools + webfetch in MemoryWorkspaceFs, no bash, maxSteps 24, cwd "/"
  remote.ts      fetch client for the FreeCode server API + SSE prompt streaming
static/        index.html, styles.css, manifest.webmanifest, sw.js, icon.svg + PNG icons (copied to dist/web by build)
scripts/       build-web.mjs (copy static + esbuild bundle), smoke-web.mjs (headless Chrome CDP smoke test), make-icons.py (Pillow)
test/          Node test runner suites: glob, vfs-tools, config, providers, agent, node, mcp, subagent, title, cli, server, web (+ helpers.ts); fixtures/fake-mcp-server.mjs is a stdio MCP test double
```

### Key invariants and gotchas

- **Build layout:** `tsc -p tsconfig.build.json` compiles `src/**` except `src/web/**` to `dist/` (NodeNext ESM, `rewriteRelativeImportExtensions` rewrites `.ts` imports to `.js`). `scripts/build-web.mjs` copies `static/` → `dist/web/` and bundles `src/web/app.ts` with esbuild (`format: "esm"`, `platform: "browser"`, `target: ["es2020", "safari14"]`, sourcemap). Keep `src/web` and anything it imports from `src/core` free of `node:*` imports and very new runtime APIs (or guard them, as `storage.ts` and `app.ts` do).
- **TypeScript style:** strict mode, `verbatimModuleSyntax` (use `import type` for types), `noImplicitOverride`. Imports use explicit relative `.ts` extensions (`../core/agent.ts`); Node built-ins use the `node:` prefix. 2-space indent, double quotes, semicolons; match surrounding style.
- **Model IDs:** sessions store the provider-qualified ref (`provider/model`), but providers receive the **bare model ID** (part after first `/`). `runAgent` sets `session.model`/`session.provider` and strips the prefix before calling `provider.stream` — `openrouter/anthropic/claude-sonnet-4.5` → provider `openrouter`, model `anthropic/claude-sonnet-4.5`. Anthropic clients call `<baseURL>/v1/messages` (base URL is the origin); OpenAI-compatible clients call `<baseURL>/chat/completions` (include `/v1` if needed).
- **Agent loop (`runAgent`):** rejects pre-aborted signals; mid-run aborts (stream or tool) return `stoppedReason: "aborted"` and emit a single `error` event with message `"Aborted"`. Provider requests get a shallow copy of the message history snapshot so mutation cannot race with streaming. Event order per step is tested in `test/agent.test.ts`: `user-message`, then (`step-start`, `text-delta`*, `assistant-message`, `tool-call`?, `permission-denied` | `tool-result`, `step-finish`)*, then `done` (with final session); failures emit `error`. Plan mode denies `edit`/`bash`/`mcp` even with auto-approve; deny rules are never overridden by `--auto`.
- **Abort plumbing:** every `fetch` and `parseSSE` in providers and `src/web/remote.ts` must receive the signal. `parseSSE` rejects pending reads promptly with AbortError and cancels the reader.
- **Workspace FS:** file tools and glob/grep take logical POSIX paths rooted at `/` (the workspace root). Real Node paths live only in `src/node` (`NodeWorkspaceFs`, `createBashTool`) and must guard against `..` and symlink escapes. Browser local mode uses `MemoryWorkspaceFs` with `BROWSER_WORKSPACE_CWD = "/"`; its snapshot is persisted in `localStorage["freecode.workspace.v1"]`. Never assume `process.cwd()` or `/` semantics inside `src/core`.
- **Sessions & storage keys:** Node/session server store files at `<dataDir>/sessions/<id>.json` (ids `^[A-Za-z0-9_-]{1,128}$`). Browser keys: settings `freecode.settings.v1`, sessions `freecode.session.<id>` (prefix-scanned, no separate index), workspace `freecode.workspace.v1`; `Clear local data` removes every `freecode.*` key. `BrowserSessionStore` and `FileSessionStore` both tolerate missing `cwd` (browser fills `"/"`).
- **MCP (`src/node/mcp.ts`):** config `mcp.<name>` entries are `local` (stdio: `command` string or `[program, ...args]`, plus `args`, `env` merged over process env) or `remote` (Streamable HTTP: `url`, `headers`, `POST` JSON-RPC, JSON or SSE responses, `mcp-session-id` header, `DELETE` on close); `type` is inferred from `url` when omitted, `enabled: false` skips. `${VAR}` is expanded in command/args/env/url/headers. Tools are registered as `mcp_<sanitized server>_<sanitized tool>` (unique, ≤64 chars), permission kind `"mcp"` (default `ask`, plan mode denies), description suffixed `(MCP server: <name>)`, and inputSchema is passed through with `type: "object"`/`properties` normalized. Connect timeout 20 s, request timeout 120 s, output capped at 100k chars. A broken server becomes a non-fatal warning in `runtime.mcpWarnings` (CLI prints `Warning: ...` to stderr), never an error. MCP is Node-only (no browser local mode). **Lifecycle:** `NodeRuntime` owns connections via `close()` — always `await runtime.close()`: CLI `run` in `finally`, interactive on `/model` or `/open` runtime swap and before exit, server prompt handler in `finally`, `/api/tools` via `connectMcpServers` in `finally`. Stdio close ends stdin, waits 200 ms for EOF shutdown, then SIGTERM/SIGKILL the process group; tests assert the fixture logs `close`. `GET /api/info` reports `features.mcp` (enabled server count); `GET /api/tools` connects MCP servers too. `redactConfig` masks every MCP `headers` and `env` value. Test suite `test/mcp.test.ts` covers stdio, HTTP/SSE, warnings, timeouts, aborts, permissions/plan mode, server API, and CLI end-to-end.
- **Subagents (`src/core/tools/subagent.ts`):** `createSubagentTool()` builds the `task` tool (permission kind `"task"`, default `ask`; default in Node runtime and browser local mode, not inside `createCoreToolRegistry`). It runs `runAgent()` in a fresh unsaved `Session` with the parent's provider, model, system prompt + `## Subagent` section, tools minus `task` (no recursion), permission config, auto-approve, plan mode, approver (`askPermission`), and abort signal. `ToolContext` carries `autoApprove`, `planMode`, and `askPermission` so composite tools can inherit them; `runAgent` populates these when executing any tool. Only a compact report (`Subagent completed (N tool call(s)).` or step-limit/aborted status, 40,000-char cap) returns to the parent; the child's messages never enter the parent session or event stream. `maxSteps` defaults to 16 (Node runtime passes `config.agent?.maxSteps` when set); child abort errors propagate as `AbortError`. Plan mode permits `task` itself, but the child still cannot edit/bash/mcp. Both `createNodeRuntime` and browser `runLocalAgent` register it, and `GET /api/tools` appends `SUBAGENT_TOOL_DEFINITION` after tooling definitions. `test/subagent.test.ts` covers loop isolation, filtering, permission/plan-mode/abort inheritance, step limits, `/api/tools`, CLI+MCP child, and browser local mode.
- **Session titles (`src/core/title.ts`):** `runAgent` derives a title from the first prompt only when `session.title === "New session"` (captured as `autoTitle` before overwriting), so explicit titles are never changed. If `options.titleModel` is set and the run was not aborted, after the loop (before the final `save()` and `done` event) it calls `generateSessionTitle()` with a `{ provider, model }` pair — **`model` must be the bare model ID** (providers never receive the `provider/` prefix). The request has no tools, `maxTokens: 64`, a 10 s timeout linked to the run signal, never throws (returns `null` on error/timeout/abort), and only runs for new-session first prompts; `cleanSessionTitle()` strips markdown/list markers, quotes, `Title:` prefixes, trailing punctuation, and caps at 60 chars. Node runtime resolves `config.smallModel` into `runtime.titleModel` (bare model) and collects failures in `runtime.warnings` (which includes `mcpWarnings`; CLI/REPL print `runtime.warnings` on startup and runtime swap); all `runAgent` call sites (CLI run, interactive, server stream + non-stream, browser local mode) pass `titleModel`. Browser local mode maps `WebSettings.smallModel` (model ID on the same provider) to config `smallModel`. `test/title.test.ts` covers cleaning, errors/timeouts/aborts, runAgent behavior, runtime resolution/warnings/config validation, CLI + server + browser local end-to-end.
- **Server:** reserves `activeSessions.add(sessionId)` before any `await` so concurrent prompts get `409` (released in `finally`). Token auth (`Authorization: Bearer ...`, timing-safe compare) gates all `/api/*` routes; `/health` and static assets are unauthenticated. Closing the request aborts the run. Static files resolve from `dist/web` (relative to compiled `dist/node/server.js`) with path-traversal checks; unknown non-API paths return 404 unless they are files (no SPA rewrite needed because the web app uses only `/` and query params). Default host/port: `127.0.0.1:4096`; env `FREECODE_HOST`, `FREECODE_PORT`, `FREECODE_CORS=1`, `FREECODE_SERVER_TOKEN`; config `server.{host,port,cors,token}`. `--config`/`FREECODE_CONFIG` replaces global+project config; otherwise global (`~/.config/freecode/config.json`) merges with nearest `freecode.json` walking up.
- **Web UI init order (`init()` in `app.ts`):** load settings → probe same-origin server on first run (≤1.8 s) → load workspace → `bindEvents()` → `renderFilesList()` → **`newSession()` before `refreshSessions()`** (because `renderSessionList()` compares summaries against `session.id`) → remote/local refresh → `refreshSessions()`. Keep `newSession()` before any `renderSessionList()` call. First run served by FreeCode auto-selects remote mode; `?mode=local|remote` and `?server=<url>&token=<token>` override.
- **Web run lifecycle:** `submitPrompt()` sets `activeRunPromise`. `applySettingsChange()` aborts and **awaits** an in-flight run before resetting to a fresh session when mode/server/token changes, so ids from the old mode/server never leak (regression-tested in `scripts/smoke-web.mjs`). Remote sessions are created lazily on first send (`sessionPersisted`); local-mode sessions are saved after each run. Stop button aborts the controller, denies any pending permission, and the bubble shows "Stopped by user.".
- **Markdown rendering:** `app.ts` builds DOM nodes only — never inject HTML strings from model/user content (`textContent` / `createElement`). Inline emphasis skips whitespace-padded tokens (`2 * 3 * 4`) and intraword underscores (`foo_bar_baz`). Keep it dependency-free and small.
- **DOM ids:** `byId()` in `app.ts` throws on missing elements; every id referenced there must exist in `static/index.html` (same for `#btn-install`, `#app-version`, etc.). `beforeinstallprompt` reveals `#btn-install` when installable.
- **Responsive/mobile CSS breakpoints:** `859px` sidebar becomes drawer (`body.sidebar-open`), `1179px` files panel becomes drawer (`body.files-open`), `480px` compact topbar (brand name hidden, 28vw model chip), `400px` mode chip collapses to a colored dot pill and icon buttons shrink to 34px. Must not overlap or scroll horizontally down to 320px width (smoke-tested). `#sidebar`/`#files-panel` use 0.22 s transforms — browser tests must wait for the transition before measuring rects. Keep `env(safe-area-inset-*)` padding.
- **PWA:** `static/sw.js` caches the app shell (`CACHE_NAME = "freecode-shell-v1"`, network-first navigations, stale-while-revalidate assets, skips `/api/` and `/health`); registration only happens on `https:`, `localhost`, or `127.0.0.1`. If you change shell caching strategy or need to invalidate old clients, bump `CACHE_NAME`. Icons are generated by `scripts/make-icons.py` (Python + Pillow) into `static/icon-{512,192,180,32}.png`; `icon.svg` is the source mark.
- **Cross-platform:** `src/node` must work on Linux, macOS, Windows, and Android/Termux: use `path`/`os` helpers from `src/node/paths.ts`, never hardcode `/bin/bash` or `~`. `createBashTool` resolves `$FREECODE_SHELL` → `/bin/bash` → `$PREFIX/bin/bash` (Termux) → `/usr/bin/bash` → `/system/bin/sh` → `/bin/sh` on Unix (detached process group, kill `-pid`), and `cmd` + `taskkill /T /F` on Windows. iOS has no Node runtime; mobile support there is the PWA (local browser workspace or remote server).

## Testing

- Runner: Node's built-in test runner on `.ts` files directly (`node --test`), `node:assert/strict`, `describe`/`it`. Async assertions must be awaited (`await assert.rejects(...)`, not `assert.throws` for promises).
- Shared helpers in `test/helpers.ts`: `startTestHttpServer` + `readRequestBody` + `sseChunk` (fake providers), `ScriptedProvider`, `parseSSE`/`collect`, `makeTempDir`/`removeTempDir`, `abortableDelay`.
- Test suites: `glob`, `vfs-tools` (VFS + root tools + webfetch), `config` (merge/env/defaults/redaction/models), `providers` (OpenAI + Anthropic streaming/JSON/errors/abort), `agent` (loop, tools, permissions, plan mode, maxSteps, abort, snapshot), `node` (NodeWorkspaceFs/symlinks, bash, config loading, instructions, FileSessionStore, runtime), `mcp` (stdio client/pagination/env/result formatting, broken/hanging servers, abort, streamable HTTP + SSE + session headers, runtime permissions/plan mode, server `/api/tools`, CLI end-to-end, config validation/redaction), `subagent` (`task` tool nesting, tool filtering, permission/plan-mode/abort inheritance, step limits, runtime + `/api/tools`, CLI child calling MCP, browser local mode), `title` (session title cleaning, provider failures/timeouts, runAgent first-prompt-only behavior, `smallModel` runtime resolution/warnings/validation, CLI, server, browser local mode), `server` (health/auth/CORS/CRUD/static/e2e streaming + concurrency 409), `cli` (subprocess `src/cli.ts`: version/help/models/config/run/sessions/stdin/tools/plan), `web` (settings helpers, browser store/workspace, local agent with fake OpenAI server + permissions + abort, remote client against a live `startServer`).
- Keep tests hermetic: no real API calls, no dependence on user env/config. CLI subprocess tests must pass a cleaned env with temp `HOME`, `FREECODE_CONFIG_DIR`, `FREECODE_DATA_DIR`, `FORCE_COLOR=0`, `NO_COLOR=1` (see `test/cli.test.ts`). Tests run in-process share module-level state where relevant (`safeStorage` memory map) — clean up keys after each test.
- Counts/byte sizes in assertions are easy to break when messages change; prefer matching textual content or recomputing expected values. Remember provider requests carry the bare model ID while the persisted session carries `provider/model`.
- `scripts/smoke-web.mjs` is the only real-browser check (no Playwright): it starts `dist/cli.js serve` + a fake CORS-enabled OpenAI-compatible server, launches headless Chrome, and drives CDP. Run `npm run build` first after any `src/` or `static/` change. It covers remote auto-detect/stream/replay, local mode + virtual files, settings validation, custom provider, Stop-button abort, settings mode switch during a run, mobile 390px/320px layouts, and fails on any browser console/exception errors. Inspect screenshots in `<tmp>/freecode-smoke-shots` when changing CSS.

## Documentation & config artifacts

- `README.md` — user guide (install, CLI, providers, config, web/PWA, Android/Termux, iOS, API, security, development, not-yet-implemented list). Keep facts in sync with code (`freecode models`, CLI flags, API routes, env vars).
- `freecode.example.json` — complete valid config example (includes `smallModel`, and `mcp` local and remote entries). There is no context compaction, session search, provider model discovery, MCP resources/prompts support, LSP, or multimodal input yet. Do not claim those in docs.
- `bin/freecode.js` — executable shim importing `../dist/cli.js`; `package.json` `bin`/`files` lists it along with `dist`, docs, and the example config.
- `static/index.html` settings hint: Anthropic-compatible base URLs are origins (no `/v1`); OpenAI-compatible base URLs include `/v1` if the server expects it. Keep `src/web/settings.ts` notes consistent.
