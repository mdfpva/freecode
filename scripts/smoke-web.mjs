#!/usr/bin/env node
// End-to-end smoke test for the FreeCode web UI / PWA in a real headless Chrome.
//
// Uses only Node built-ins (child_process, WebSocket, fetch) and the Chrome
// DevTools Protocol — no Playwright/Puppeteer dependency.
//
// Usage:
//   npm run build && node scripts/smoke-web.mjs
//
// Environment:
//   CHROME_PATH   Path to a Chrome/Chromium binary (auto-detected otherwise).
//   SMOKE_SHOTS   Directory for screenshots (default: <tmp>/freecode-smoke-shots).
//   SMOKE_HEADFUL Set to "1" to run a visible browser (useful for debugging).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(rootDir, "dist", "cli.js");

function log(message) {
  process.stdout.write(`[smoke] ${message}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${label}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function findChrome() {
  if (process.env.CHROME_PATH && fsSync.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            path.join(process.env.PROGRAMFILES ?? "", "Google/Chrome/Application/chrome.exe"),
            path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Google/Chrome/Application/chrome.exe"),
            path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fsSync.existsSync(candidate)) return candidate;
      continue;
    }
    const lookup = spawnSync(process.platform === "win32" ? "where" : "which", [candidate], {
      encoding: "utf8",
    });
    if (lookup.status === 0) {
      const found = lookup.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (found) return found;
    }
  }
  throw new Error("No Chrome/Chromium found. Set CHROME_PATH to run the web smoke test.");
}

async function waitForHttp(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label} at ${url}: ${lastError?.message ?? "unknown error"}`);
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Minimal Chrome DevTools Protocol client                                    */
/* -------------------------------------------------------------------------- */

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result ?? {});
        return;
      }
      if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {}, message.sessionId);
      }
    });
    ws.addEventListener("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`Failed to connect to CDP at ${url}`)), { once: true });
    });
    return new CdpClient(ws);
  }

  on(method, listener) {
    const list = this.listeners.get(method) ?? [];
    list.push(listener);
    this.listeners.set(method, list);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

class Page {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.errors = [];
    this.dialogMessages = [];
    this.autoAcceptDialogs = true;
  }

  static async open(browser, url = "about:blank") {
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(browser, sessionId);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Log.enable");
    page.cdp.on("Runtime.exceptionThrown", (params, eventSession) => {
      if (eventSession !== page.sessionId) return;
      const details = params.exceptionDetails;
      const text = details.exception?.description ?? details.text ?? "Unknown exception";
      page.errors.push(`exception: ${text}`);
    });
    page.cdp.on("Runtime.consoleAPICalled", (params, eventSession) => {
      if (eventSession !== page.sessionId) return;
      if (params.type !== "error" && params.type !== "assert") return;
      const text = params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" ");
      page.errors.push(`console.${params.type}: ${text}`);
    });
    page.cdp.on("Log.entryAdded", (params, eventSession) => {
      if (eventSession !== page.sessionId) return;
      if (params.entry.level !== "error") return;
      page.errors.push(`log: ${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ""}`);
    });
    page.cdp.on("Page.javascriptDialogOpening", (params, eventSession) => {
      if (eventSession !== page.sessionId) return;
      page.dialogMessages.push(params.message);
      if (page.autoAcceptDialogs) {
        page.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
      }
    });
    if (url !== "about:blank") await page.goto(url);
    return page;
  }

  send(method, params = {}) {
    return this.cdp.send(method, params, this.sessionId);
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await this.waitFor(`document.readyState !== "loading"`, 15_000, `load ${url}`);
  }

  async reload() {
    await this.send("Page.reload", { ignoreCache: false });
    await sleep(150);
    await this.waitFor(`document.readyState === "complete"`, 15_000, "reload");
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(`Evaluation failed: ${details.exception?.description ?? details.text}\n${expression}`);
    }
    return result.result?.value;
  }

  async waitFor(expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let lastValue;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        lastValue = await this.evaluate(`return Boolean(${expression});`);
        if (lastValue) return;
      } catch (error) {
        lastError = error;
      }
      await sleep(60);
    }
    throw new Error(
      `Timed out waiting for: ${label ?? expression}${lastError ? ` (${lastError.message})` : ""}`,
    );
  }

  text(selector) {
    return this.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent.trim() : null;`,
    );
  }

  async fill(selector, value) {
    await this.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)});
       if (!el) throw new Error(${JSON.stringify(`Missing element ${selector}`)});
       el.focus();
       el.value = ${JSON.stringify(value)};
       el.dispatchEvent(new Event("input", { bubbles: true }));
       el.dispatchEvent(new Event("change", { bubbles: true }));
       return true;`,
    );
  }

  async click(selector) {
    await this.evaluate(
      `const el = document.querySelector(${JSON.stringify(selector)});
       if (!el) throw new Error(${JSON.stringify(`Missing element ${selector}`)});
       el.click();
       return true;`,
    );
  }

  async submitPrompt(text) {
    await this.fill("#prompt", text);
    await this.evaluate(`document.getElementById("composer").requestSubmit(); return true;`);
  }

  async setViewport(width, height, mobile, deviceScaleFactor = 1) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile,
    });
  }

  async screenshot(filePath) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    await fs.writeFile(filePath, Buffer.from(data, "base64"));
  }
}

/* -------------------------------------------------------------------------- */
/* Fake browser-reachable OpenAI-compatible provider                          */
/* -------------------------------------------------------------------------- */

function startFakeProvider() {
  const state = { requests: 0, abortedSlow: 0 };
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, anthropic-version, x-api-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { ...cors, "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "smoke-paid",
              name: "Smoke Paid",
              context_length: 128000,
              pricing: { prompt: "0.000001", completion: "0.000002" },
            },
            {
              id: "smoke-free:free",
              name: "Smoke Free",
              context_length: 16000,
              pricing: { prompt: "0", completion: "0" },
            },
          ],
        }),
      );
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      state.requests++;
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // ignore malformed body; treated as normal request
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
      res.writeHead(200, {
        ...cors,
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const delta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
      const finish = () => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      };
      if (prompt.includes("slow")) {
        res.write(delta("Thinking about it"));
        const timer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(": keep-alive\n\n");
        }, 400);
        timer.unref?.();
        let done = false;
        const onClose = () => {
          if (done) return;
          done = true;
          clearInterval(timer);
          state.abortedSlow++;
        };
        req.on("close", onClose);
        res.on("close", onClose);
        // Never finishes on its own: the UI must abort it. Safety net ends it after 20s.
        const safety = setTimeout(() => {
          if (!done) {
            done = true;
            clearInterval(timer);
            if (!res.writableEnded) {
              res.write(delta(" (safety timeout)"));
              finish();
            }
          }
        }, 20_000);
        safety.unref?.();
        return;
      }
      res.write(delta("All done from the fake provider."));
      finish();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        state,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

async function main() {
  if (!fsSync.existsSync(cliPath)) {
    throw new Error(`Missing ${cliPath}. Run "npm run build" first.`);
  }
  const chromePath = findChrome();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "freecode-smoke-"));
  const shotsDir = process.env.SMOKE_SHOTS || path.join(os.tmpdir(), "freecode-smoke-shots");
  await fs.mkdir(shotsDir, { recursive: true });
  const profileDir = path.join(tempDir, "chrome-profile");
  const projectDir = path.join(tempDir, "project");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, "README.md"), "# Smoke project\n", "utf8");
  const configPath = path.join(tempDir, "config.json");
  await fs.writeFile(configPath, JSON.stringify({ model: "mock/echo" }), "utf8");

  const serverPort = await getFreePort();
  const debugPort = await getFreePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;

  let serverLog = "";
  const serverProc = spawn(
    process.execPath,
    [cliPath, "serve", "--host", "127.0.0.1", "--port", String(serverPort), "--config", configPath],
    {
      cwd: projectDir,
      env: {
        ...process.env,
        FREECODE_DATA_DIR: path.join(tempDir, "data"),
        FREECODE_CONFIG_DIR: path.join(tempDir, "config"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverProc.stdout.setEncoding("utf8");
  serverProc.stderr.setEncoding("utf8");
  serverProc.stdout.on("data", (chunk) => (serverLog += chunk));
  serverProc.stderr.on("data", (chunk) => (serverLog += chunk));

  let chromeProc;
  let cdp;
  let page;
  let fakeProvider;
  let exitCode = 0;
  try {
    const health = await waitForHttp(`${serverUrl}/health`, 15_000, "freecode server");
    assertEqual((await health.json()).status, "ok", "health.status");
    log(`FreeCode server ready at ${serverUrl}`);

    // Static assets & API reachable without a browser.
    for (const asset of [
      "/",
      "/app.js",
      "/styles.css",
      "/manifest.webmanifest",
      "/sw.js",
      "/icon.svg",
      "/icon-192.png",
      "/icon-512.png",
      "/icon-180.png",
      "/api/info",
    ]) {
      const response = await fetch(`${serverUrl}${asset}`);
      assert(response.ok, `GET ${asset} should be 200, got ${response.status}`);
    }

    fakeProvider = await startFakeProvider();
    chromeProc = spawn(
      chromePath,
      [
        ...(process.env.SMOKE_HEADFUL === "1" ? [] : ["--headless=new"]),
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-scrollbars",
        "--mute-audio",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let chromeErr = "";
    chromeProc.stderr.setEncoding("utf8");
    chromeProc.stderr.on("data", (chunk) => (chromeErr += chunk));

    let version;
    try {
      version = await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, 20_000, "Chrome DevTools");
    } catch (error) {
      throw new Error(`${error.message}\nChrome stderr:\n${chromeErr.slice(-2000)}`);
    }
    const versionInfo = await version.json();
    log(`Browser: ${versionInfo.Browser}`);
    cdp = await CdpClient.connect(versionInfo.webSocketDebuggerUrl);
    page = await Page.open(cdp);
    await page.setViewport(1280, 860, false);

    /* ---------------------------- Scenario A: remote ---------------------------- */
    log("A. first run served by FreeCode server (auto-detect remote mode)");
    await page.goto(`${serverUrl}/`);
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Remote" &&
       document.getElementById("storage-note").textContent.includes("freecode v")`,
      12_000,
      "remote auto-detection",
    );
    assertEqual(await page.text("#mode-chip"), "Remote", "mode chip");
    assertEqual(await page.text("#model-chip-text"), "mock/echo", "remote default model chip");
    assert((await page.text("#storage-note")).includes(projectDir), "storage note shows server cwd");
    assert((await page.text("#composer-hint")).includes("connected"), "composer hint shows connected");
    assert((await page.text("#messages")).includes("What are we building?"), "empty state shown");
    assertEqual(await page.evaluate(`return JSON.parse(localStorage.getItem("freecode.settings.v1")).mode;`), "remote", "stored mode");

    await page.submitPrompt("hello from chrome remote");
    await page.waitFor(
      `document.querySelector(".msg.assistant .md")?.textContent.includes("Mock response: hello from chrome remote")`,
      15_000,
      "remote mock response",
    );
    await page.waitFor(
      `document.getElementById("session-list").textContent.includes("hello from chrome remote")`,
      10_000,
      "remote session in sidebar",
    );
    assertEqual(await page.evaluate(`return !document.getElementById("btn-send").classList.contains("hidden") && document.getElementById("btn-stop").classList.contains("hidden");`), true, "composer idle after run");
    const remoteSessions = await (await fetch(`${serverUrl}/api/sessions`)).json();
    assertEqual(remoteSessions.sessions.length, 1, "server session count");
    const remoteSession = await (await fetch(`${serverUrl}/api/sessions/${remoteSessions.sessions[0].id}`)).json();
    assertEqual(remoteSession.session.messages.length, 2, "server session message count");
    assertEqual(remoteSession.session.messages[0].content, "hello from chrome remote", "persisted user message");
    await page.screenshot(path.join(shotsDir, "desktop-remote.png"));

    // Reload: session list is rebuilt from the server and opening replays the conversation.
    await page.reload();
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Remote" &&
       document.getElementById("session-list").textContent.includes("hello from chrome remote")`,
      12_000,
      "remote state after reload",
    );
    assert((await page.text("#messages")).includes("What are we building?"), "new chat after reload starts empty");
    await page.click(".session-open");
    await page.waitFor(
      `document.querySelector(".msg.user")?.textContent.includes("hello from chrome remote") &&
       document.querySelector(".msg.assistant .md")?.textContent.includes("Mock response: hello from chrome remote")`,
      10_000,
      "remote session replay",
    );
    // Session search filters the sidebar by message content and clears back to all sessions.
    await page.fill("#session-search", "definitely-not-present");
    await page.waitFor(
      `document.getElementById("session-list").textContent.includes('No sessions match')`,
      5_000,
      "remote session search empty state",
    );
    await page.fill("#session-search", "chrome remote");
    await page.waitFor(
      `document.getElementById("session-list").textContent.includes("hello from chrome remote")`,
      5_000,
      "remote session search match",
    );
    await page.fill("#session-search", "");
    // New chat resets to the empty state.
    await page.click("#btn-new-session");
    await page.waitFor(`!!document.querySelector(".empty-state")`, 5_000, "new chat empty state");
    await page.waitFor(
      `document.getElementById("session-list").textContent.includes("hello from chrome remote")`,
      5_000,
      "session search cleared",
    );
    log("   remote prompt, persistence, replay, search, and new chat OK");

    /* ----------------------------- Scenario B: local ---------------------------- */
    log("B. local browser workspace mode (?mode=local)");
    await page.goto(`${serverUrl}/?mode=local`);
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Local" &&
       document.getElementById("storage-note").textContent.includes("saved in this browser")`,
      12_000,
      "local mode init",
    );
    assertEqual(await page.text("#model-chip-text"), "mock/echo", "local default model chip");
    assert((await page.text("#composer-hint")).includes("bash is unavailable"), "local hint mentions no bash");
    assertEqual(await page.evaluate(`return document.body.classList.contains("files-hidden");`), true, "local mode hides files panel by default on desktop");
    assert((await page.text("#messages")).includes("private virtual workspace"), "local empty state copy");

    await page.submitPrompt("local hello");
    await page.waitFor(
      `document.querySelector(".msg.assistant .md")?.textContent.includes("Mock response: local hello")`,
      15_000,
      "local mock response",
    );
    await page.waitFor(
      `document.getElementById("session-list").textContent.includes("local hello")`,
      10_000,
      "local session in sidebar",
    );
    assertEqual(
      await page.evaluate(
        `const raw = localStorage.getItem("freecode.workspace.v1"); return raw ? JSON.stringify(JSON.parse(raw)) : "null";`,
      ),
      "{}",
      "workspace has no files before any writes",
    );

    // Files panel: create a file through the editor.
    await page.click("#btn-files");
    await page.waitFor(`!document.body.classList.contains("files-hidden")`, 5_000, "files panel opens");
    await page.click("#btn-new-file");
    await page.waitFor(`!document.getElementById("file-editor").hidden`, 5_000, "file editor opens");
    await page.fill("#file-name", "/notes/hello.md");
    await page.fill("#file-content", "hello from the local editor\n");
    await page.click("#btn-save-file");
    await page.waitFor(`document.getElementById("toast").textContent.includes("Saved /notes/hello.md")`, 5_000, "save toast");
    await page.waitFor(
      `document.getElementById("files-list").textContent.includes("notes/hello.md")`,
      5_000,
      "saved file listed",
    );
    assertEqual(
      await page.evaluate(
        `const raw = localStorage.getItem("freecode.workspace.v1"); return raw ? JSON.parse(raw)["/notes/hello.md"] : null;`,
      ),
      "hello from the local editor\n",
      "workspace persisted in localStorage",
    );
    await page.click("#btn-close-editor");
    await page.waitFor(`!document.getElementById("files-list").hidden`, 5_000, "back to files list");

    // Toggle chips persist in settings.
    await page.click("#chip-auto");
    await page.click("#chip-plan");
    assertEqual(
      await page.evaluate(
        `const s = JSON.parse(localStorage.getItem("freecode.settings.v1")); return s.autoApprove === true && s.planMode === true;`,
      ),
      true,
      "chip toggles persisted",
    );
    await page.click("#chip-auto");
    await page.click("#chip-plan");

    // Settings validation: missing API key keeps the dialog open with an error.
    await page.click("#btn-settings");
    await page.waitFor(`document.getElementById("settings-dialog").open`, 5_000, "settings dialog opens");
    await page.fill("#set-provider", "openai");
    await page.waitFor(`document.getElementById("set-model").value === "gpt-4.1"`, 3_000, "provider switch fills defaults");
    assertEqual(await page.evaluate(`return document.getElementById("provider-note").textContent.includes("OpenAI");`), true, "provider note updates");
    await page.evaluate(`document.getElementById("settings-form").requestSubmit(); return true;`);
    await page.waitFor(`!document.getElementById("settings-error").hidden`, 3_000, "settings validation error");
    assert((await page.text("#settings-error")).includes("API key is required"), "missing key error text");
    assertEqual(await page.evaluate(`return document.getElementById("settings-dialog").open;`), true, "dialog stays open on error");

    // Configure a custom OpenAI-compatible provider pointing at the fake server.
    await page.fill("#set-provider", "custom-openai");
    await page.waitFor(`document.getElementById("set-model").value === ""`, 3_000, "custom provider clears model");
    await page.fill("#set-model", "smoke-model");
    await page.fill("#set-baseurl", `${fakeProvider.url}/v1`);
    await page.fill("#set-apikey", "smoke-key");

    // Fetch the live model catalog from the fake provider, filter to free models, and pick one.
    await page.click("#btn-fetch-models");
    await page.waitFor(
      `document.getElementById("model-catalog-status").textContent.includes("Loaded 2 models")`,
      10_000,
      "model catalog fetched",
    );
    assertEqual(
      await page.evaluate(`return document.getElementById("model-picker").options.length;`),
      3,
      "model picker shows fetched models",
    );
    assert(
      (await page.text("#model-catalog-status")).includes("1 free"),
      "catalog status reports free models",
    );
    await page.click("#models-free-only");
    await page.waitFor(
      `document.getElementById("model-picker").textContent.includes("smoke-free:free")`,
      3_000,
      "free model appears in picker",
    );
    assertEqual(
      await page.evaluate(
        `const text = document.getElementById("model-picker").textContent; return text.includes("smoke-paid") || !text.includes("free · 16K context");`,
      ),
      false,
      "free-only catalog hides paid models and shows metadata",
    );
    await page.evaluate(
      `const picker = document.getElementById("model-picker"); picker.value = "smoke-free:free"; picker.dispatchEvent(new Event("change", { bubbles: true })); return true;`,
    );
    assertEqual(
      await page.evaluate(`return document.getElementById("set-model").value;`),
      "smoke-free:free",
      "picking a catalog model fills the model input",
    );
    await page.fill("#set-model", "smoke-model");
    await page.evaluate(`document.getElementById("settings-form").requestSubmit(); return true;`);
    await page.waitFor(`!document.getElementById("settings-dialog").open`, 5_000, "settings dialog closes after save");
    await page.waitFor(`document.getElementById("model-chip-text").textContent === "custom-openai/smoke-model"`, 5_000, "model chip after settings save");
    await page.waitFor(`document.getElementById("toast").textContent.includes("Using custom-openai/smoke-model")`, 5_000, "settings save toast");

    // Local agent with the custom provider hits the cross-origin fake endpoint.
    await page.submitPrompt("quick question");
    await page.waitFor(
      `Array.from(document.querySelectorAll(".msg.assistant .md")).some((node) => node.textContent.includes("All done from the fake provider."))`,
      15_000,
      "custom provider response",
    );
    assertEqual(fakeProvider.state.requests, 1, "fake provider request count");

    // Abort: a stalled stream stops via the Stop button and leaves the composer usable.
    await page.submitPrompt("please be slow");
    await page.waitFor(
      `Array.from(document.querySelectorAll(".msg.assistant .md")).some((node) => node.textContent.includes("Thinking about it"))`,
      10_000,
      "slow response starts streaming",
    );
    assertEqual(await page.evaluate(`return !document.getElementById("btn-stop").classList.contains("hidden");`), true, "stop button visible while running");
    await page.click("#btn-stop");
    await page.waitFor(
      `document.getElementById("btn-stop").classList.contains("hidden") &&
       !document.getElementById("btn-send").classList.contains("hidden")`,
      10_000,
      "composer returns to idle after stop",
    );
    await page.waitFor(
      `Array.from(document.querySelectorAll(".msg-note")).some((node) => node.textContent.includes("Stopped by user."))`,
      5_000,
      "aborted note shown",
    );
    assert(fakeProvider.state.abortedSlow >= 1, "fake provider observed the aborted request");

    // The app still works after an abort.
    await page.submitPrompt("quick again");
    await page.waitFor(
      `Array.from(document.querySelectorAll(".msg.assistant .md")).filter((node) => node.textContent.includes("All done from the fake provider.")).length >= 2`,
      15_000,
      "prompt after abort",
    );
    assertEqual(fakeProvider.state.requests, 3, "fake provider handled the follow-up prompt");
    assertEqual(fakeProvider.state.abortedSlow, 1, "exactly one slow request was aborted");

    // Local persistence across reload: session, messages, and workspace file.
    await page.reload();
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Local" &&
       document.getElementById("model-chip-text").textContent === "custom-openai/smoke-model" &&
       document.getElementById("session-list").textContent.includes("local hello")`,
      12_000,
      "local state after reload",
    );
    await page.click(".session-open");
    await page.waitFor(
      `document.querySelector(".msg.user")?.textContent.includes("local hello") &&
       document.querySelector(".msg.assistant .md")?.textContent.includes("Mock response: local hello")`,
      10_000,
      "local session replay",
    );
    // Manual compaction summarizes the oldest local turn into a collapsible summary.
    await page.click("#btn-compact");
    await page.waitFor(
      `!document.getElementById("toast").hidden && document.getElementById("toast").textContent.includes("Compacted")`,
      10_000,
      "local compaction toast",
    );
    await page.waitFor(
      `!!document.querySelector(".compact-summary") &&
       document.querySelector(".compact-summary")?.textContent.includes("All done from the fake provider.")`,
      5_000,
      "compaction summary rendered",
    );
    assertEqual(fakeProvider.state.requests, 4, "fake provider handled the compaction summary request");
    await page.click("#btn-files");
    await page.waitFor(`document.getElementById("files-list").textContent.includes("notes/hello.md")`, 5_000, "workspace file after reload");
    await page.screenshot(path.join(shotsDir, "desktop-local.png"));

    // Delete the active session (confirm dialog auto-accepted).
    await page.click(".session-item.active .session-delete");
    await page.waitFor(`!!document.querySelector(".empty-state")`, 5_000, "new session after delete");
    await page.waitFor(
      `Array.from(document.querySelectorAll(".session-open")).every((node) => !node.textContent.includes("local hello"))`,
      5_000,
      "deleted session removed from list",
    );
    assert(page.dialogMessages.some((message) => message.includes('Delete session "local hello"')), "delete confirmation shown");

    // Switching connection settings while a response is streaming aborts the run cleanly and
    // starts a fresh session in the new mode (no carry-over of the old session id).
    await page.submitPrompt("please be slow once more");
    await page.waitFor(
      `Array.from(document.querySelectorAll(".msg.assistant .md")).some((node) => node.textContent.includes("Thinking about it"))`,
      10_000,
      "slow run before mode switch",
    );
    await page.click("#btn-settings");
    await page.waitFor(`document.getElementById("settings-dialog").open`, 5_000, "settings opens during a run");
    await page.click('input[name="settings-mode"][value="remote"]');
    await page.waitFor(`!document.getElementById("settings-remote").hidden`, 3_000, "remote settings section shown");
    await page.evaluate(`document.getElementById("settings-form").requestSubmit(); return true;`);
    await page.waitFor(`!document.getElementById("settings-dialog").open`, 5_000, "settings closes on mode switch");
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Remote" &&
       document.getElementById("storage-note").textContent.startsWith("freecode v") &&
       document.getElementById("session-list").textContent.includes("hello from chrome remote") &&
       !!document.querySelector(".empty-state") &&
       document.getElementById("btn-stop").classList.contains("hidden") &&
       !document.getElementById("btn-send").classList.contains("hidden")`,
      12_000,
      "clean switch to remote mode after aborting the local run",
    );
    assertEqual(await page.evaluate(`return document.querySelectorAll(".msg").length;`), 0, "no leftover messages after mode switch");
    await page.waitFor(`!document.getElementById("toast").hidden && document.getElementById("toast").textContent.includes("Connected")`, 5_000, "connected toast after mode switch");
    assertEqual(fakeProvider.state.abortedSlow, 2, "slow run aborted by the mode switch");
    log("   local prompt, files editor, settings, custom provider, abort, persistence, mode-switch abort OK");

    /* ---------------------------- Scenario C: mobile ---------------------------- */
    log("C. mobile viewport (390x844) remote mode");
    await page.setViewport(390, 844, true, 2);
    await page.goto(`${serverUrl}/?mode=remote`);
    await page.waitFor(
      `document.getElementById("mode-chip").textContent === "Remote" &&
       document.getElementById("session-list").textContent.includes("hello from chrome remote")`,
      12_000,
      "remote mode on mobile",
    );
    assertEqual(
      await page.evaluate(`return document.documentElement.scrollWidth <= window.innerWidth + 1;`),
      true,
      "no horizontal overflow on mobile",
    );
    // The sidebar is a drawer on mobile: hidden until the menu button is pressed.
    assertEqual(
      await page.evaluate(`const rect = document.getElementById("sidebar").getBoundingClientRect(); return rect.right <= 1 || rect.left >= window.innerWidth - 1;`),
      true,
      "sidebar starts off-canvas on mobile",
    );
    await page.click("#btn-menu");
    await page.waitFor(
      `document.body.classList.contains("sidebar-open") && !document.getElementById("backdrop").hidden`,
      5_000,
      "sidebar drawer opens",
    );
    await page.waitFor(
      `(() => { const rect = document.getElementById("sidebar").getBoundingClientRect(); return rect.left >= -1 && rect.right <= window.innerWidth + 1; })()`,
      3_000,
      "sidebar drawer slides into the viewport",
    );
    await page.screenshot(path.join(shotsDir, "mobile-remote-sidebar.png"));
    await page.click("#backdrop");
    await page.waitFor(`!document.body.classList.contains("sidebar-open") && document.getElementById("backdrop").hidden`, 5_000, "sidebar drawer closes");
    await page.waitFor(`!document.getElementById("backdrop").classList.contains("hidden") || document.getElementById("backdrop").hidden`, 3_000, "backdrop hidden");

    // Files button opens the files drawer with the remote notice.
    await page.click("#btn-files");
    await page.waitFor(
      `document.body.classList.contains("files-open") && document.getElementById("files-list").textContent.includes("server")`,
      5_000,
      "remote files drawer",
    );
    await page.waitFor(
      `(() => { const rect = document.getElementById("files-panel").getBoundingClientRect(); return rect.left >= -1 && rect.right <= window.innerWidth + 1; })()`,
      3_000,
      "files drawer slides into the viewport",
    );
    await page.screenshot(path.join(shotsDir, "mobile-remote-files.png"));
    await page.click("#backdrop");
    await page.waitFor(`!document.body.classList.contains("files-open")`, 5_000, "files drawer closes");
    await page.waitFor(
      `(() => { const rect = document.getElementById("files-panel").getBoundingClientRect(); return rect.left >= window.innerWidth - 1; })()`,
      3_000,
      "files drawer slides off-canvas",
    );

    // Send a prompt from the mobile layout.
    await page.submitPrompt("mobile hello");
    await page.waitFor(
      `document.querySelector(".msg.assistant .md")?.textContent.includes("Mock response: mobile hello")`,
      15_000,
      "mobile remote prompt",
    );
    await page.waitFor(
      `document.documentElement.scrollWidth <= window.innerWidth + 1`,
      3_000,
      "no horizontal overflow after messages",
    );
    await page.screenshot(path.join(shotsDir, "mobile-remote-chat.png"));

    // Settings dialog fits the mobile viewport.
    await page.click("#btn-settings");
    await page.waitFor(`document.getElementById("settings-dialog").open`, 5_000, "mobile settings opens");
    const dialogRect = await page.evaluate(
      `const rect = document.getElementById("settings-dialog").getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, vw: window.innerWidth, vh: window.innerHeight };`,
    );
    assert(dialogRect.left >= -1 && dialogRect.right <= dialogRect.vw + 1, "settings dialog fits horizontally on mobile");
    await page.screenshot(path.join(shotsDir, "mobile-settings.png"));
    await page.click("#btn-cancel-settings");
    await page.waitFor(`!document.getElementById("settings-dialog").open`, 3_000, "mobile settings closes");

    // Very narrow phones (320px): the topbar still fits without horizontal overflow.
    await page.setViewport(320, 640, true, 2);
    await page.waitFor(
      `document.documentElement.scrollWidth <= window.innerWidth + 1`,
      3_000,
      "no horizontal overflow at 320px",
    );
    const topbar = await page.evaluate(
      `const settings = document.getElementById("btn-settings").getBoundingClientRect();
       const brand = document.querySelector(".brand").getBoundingClientRect();
       const model = document.getElementById("btn-model").getBoundingClientRect();
       const install = document.getElementById("btn-install");
       const installRect = install.hidden ? null : install.getBoundingClientRect();
       return {
         settingsRight: settings.right,
         brandRight: brand.right,
         modelLeft: model.left,
         installRight: installRect ? installRect.right : 0,
         filesLeft: document.getElementById("btn-files").getBoundingClientRect().left,
       };`,
    );
    assert(topbar.settingsRight <= 321, `settings button fits inside 320px viewport (right=${topbar.settingsRight})`);
    assert(topbar.brandRight <= topbar.modelLeft + 0.5, "brand and model chip do not overlap at 320px");
    assert(topbar.installRight <= topbar.filesLeft + 0.5, "install and files buttons do not overlap at 320px");
    await page.screenshot(path.join(shotsDir, "mobile-320.png"));
    log("   mobile drawers, prompts, settings dialog, and 320px layout OK");

    /* ------------------------- Console errors & cleanup ------------------------ */
    if (page.errors.length > 0) {
      throw new Error(`Browser reported ${page.errors.length} error(s):\n  - ${page.errors.join("\n  - ")}`);
    }

    log(`PASS — screenshots saved to ${shotsDir}`);
  } catch (error) {
    exitCode = 1;
    console.error(`\n[smoke] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    if (page?.errors?.length) console.error(`[smoke] Browser errors:\n  - ${page.errors.join("\n  - ")}`);
    if (page) {
      try {
        const diagnostics = await page.evaluate(`return {
          url: location.href,
          modeChip: document.getElementById("mode-chip")?.textContent,
          storageNote: document.getElementById("storage-note")?.textContent,
          modelChip: document.getElementById("model-chip-text")?.textContent,
          hint: document.getElementById("composer-hint")?.textContent,
          sessions: document.getElementById("session-list")?.textContent,
          messages: document.getElementById("messages")?.textContent?.slice(0, 300),
          settings: localStorage.getItem("freecode.settings.v1"),
          toast: document.getElementById("toast")?.textContent,
        };`);
        console.error(`[smoke] Page state: ${JSON.stringify(diagnostics, null, 2)}`);
        await page.screenshot(path.join(shotsDir, "failure.png")).catch(() => undefined);
      } catch (diagnosticError) {
        console.error(`[smoke] Could not collect page diagnostics: ${diagnosticError.message}`);
      }
    }
    if (serverLog.trim()) console.error(`[smoke] Server log:\n${serverLog.slice(-3000)}`);
  } finally {
    cdp?.close();
    if (chromeProc) {
      try {
        chromeProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await waitForExit(chromeProc, 3000);
    }
    await fakeProvider?.close();
    try {
      serverProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await waitForExit(serverProc, 3000);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
