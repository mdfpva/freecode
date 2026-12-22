import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { maskSecret } from "../src/core/accounts.ts";
import {
  buildOpenRouterAuthUrl,
  codeChallengeForVerifier,
  exchangeOpenRouterCode,
  extractOAuthCode,
  generatePkce,
} from "../src/core/oauth.ts";
import {
  addProviderAccount,
  listProviderAccounts,
  loginOpenRouter,
  obtainOpenRouterKey,
  removeProviderAccount,
} from "../src/node/auth.ts";
import {
  makeTempDir,
  readRequestBody,
  removeTempDir,
  startTestHttpServer,
} from "./helpers.ts";

class MemoryWritable extends Writable {
  chunks: string[] = [];
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    callback();
  }
  text(): string {
    return this.chunks.join("");
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("OAuth PKCE helpers", () => {
  it("computes S256 challenges and generates PKCE pairs", async () => {
    assert.equal(
      await codeChallengeForVerifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    const pair = await generatePkce();
    assert.match(pair.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(pair.challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await codeChallengeForVerifier(pair.verifier), pair.challenge);
    assert.notEqual(pair.verifier, pair.challenge);
    const second = await generatePkce();
    assert.notEqual(second.verifier, pair.verifier);
  });

  it("builds authorization URLs and extracts codes from pasted input", () => {
    const withCallback = buildOpenRouterAuthUrl({
      authUrl: "http://auth.test/auth",
      callbackUrl: "http://127.0.0.1:4321/callback",
      codeChallenge: "challenge",
      keyLabel: "FreeCode",
      limit: 5,
      state: "s1",
    });
    assert.equal(withCallback.startsWith("http://auth.test/auth?"), true);
    const parsed = new URL(withCallback);
    assert.equal(parsed.searchParams.get("callback_url"), "http://127.0.0.1:4321/callback");
    assert.equal(parsed.searchParams.get("code_challenge"), "challenge");
    assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
    assert.equal(parsed.searchParams.get("key_label"), "FreeCode");
    assert.equal(parsed.searchParams.get("limit"), "5");
    assert.equal(parsed.searchParams.get("state"), "s1");

    const manual = new URL(
      buildOpenRouterAuthUrl({ authUrl: "http://auth.test/auth?x=1", codeChallenge: "c" }),
    );
    assert.equal(manual.searchParams.get("callback_url"), null);
    assert.equal(manual.searchParams.get("code_challenge_method"), "S256");
    assert.equal(manual.searchParams.get("x"), "1");

    assert.equal(extractOAuthCode("  abc123  "), "abc123");
    assert.equal(
      extractOAuthCode("http://localhost:3000/?code=from-url&state=xyz"),
      "from-url",
    );
    assert.equal(extractOAuthCode('"http://localhost/?code=quoted"'), "quoted");
    assert.throws(
      () => extractOAuthCode("http://localhost/?error=access_denied&error_description=nope"),
      /OpenRouter authorization failed: access_denied \(nope\)/,
    );
    assert.throws(
      () => extractOAuthCode("http://localhost/?state=only"),
      /does not contain a "code" parameter/,
    );
    assert.throws(() => extractOAuthCode("   "), /No authorization code provided/);
  });

  it("exchanges codes, reports errors, and respects abort/timeout", async () => {
    const requests: Array<Record<string, unknown>> = [];
    let mode: "ok" | "error" | "badjson" | "nokey" | "hang" = "ok";
    const server = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      requests.push(body);
      if (mode === "ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ key: "  sk-or-token  " }));
      } else if (mode === "error") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid code" } }));
      } else if (mode === "badjson") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not json");
      } else if (mode === "nokey") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ other: true }));
      } else {
        setTimeout(() => {
          try {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ key: "late" }));
          } catch {
            // connection already closed
          }
        }, 200);
      }
    });
    try {
      const key = await exchangeOpenRouterCode({
        code: " auth-code ",
        codeVerifier: "verifier-1",
        endpoint: server.url,
      });
      assert.equal(key, "sk-or-token");
      assert.deepEqual(requests[0], {
        code: "auth-code",
        code_verifier: "verifier-1",
        code_challenge_method: "S256",
      });

      mode = "error";
      await assert.rejects(
        () => exchangeOpenRouterCode({ code: "bad", codeVerifier: "v", endpoint: server.url }),
        /OpenRouter key exchange failed \(400\): invalid code/,
      );
      mode = "badjson";
      await assert.rejects(
        () => exchangeOpenRouterCode({ code: "x", codeVerifier: "v", endpoint: server.url }),
        /invalid JSON response/,
      );
      mode = "nokey";
      await assert.rejects(
        () => exchangeOpenRouterCode({ code: "x", codeVerifier: "v", endpoint: server.url }),
        /did not contain an API key/,
      );
      mode = "ok";
      await assert.rejects(
        () => exchangeOpenRouterCode({ code: "x", codeVerifier: "v", endpoint: "http://127.0.0.1:1" }),
        /OpenRouter key exchange failed/,
      );

      mode = "hang";
      await assert.rejects(
        () =>
          exchangeOpenRouterCode({
            code: "x",
            codeVerifier: "v",
            endpoint: server.url,
            timeoutMs: 30,
          }),
        /timed out/,
      );
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        () =>
          exchangeOpenRouterCode({
            code: "x",
            codeVerifier: "v",
            endpoint: server.url,
            signal: controller.signal,
          }),
        (error: unknown) => error instanceof Error && error.name === "AbortError",
      );
    } finally {
      await server.close();
    }
  });
});

describe("OpenRouter browser sign-in flows", () => {
  let exchangeServer: Awaited<ReturnType<typeof startTestHttpServer>>;
  let exchangeBodies: Array<Record<string, unknown>>;
  let responseKey = "sk-or-fetched-key";

  before(async () => {
    exchangeBodies = [];
    exchangeServer = await startTestHttpServer(async (req, res) => {
      exchangeBodies.push(JSON.parse(await readRequestBody(req)) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ key: responseKey }));
    });
  });

  after(async () => {
    await exchangeServer.close();
  });

  it("completes the loopback flow, verifies state/PKCE, and exchanges the code", async () => {
    exchangeBodies.length = 0;
    responseKey = "sk-or-loopback";
    let capturedAuthUrl = "";
    let callbackStatus = 0;
    let wrongStateStatus = 0;
    let receivedVerifier: string | undefined;
    const result = await obtainOpenRouterKey({
      authUrl: "http://auth.test/auth",
      exchangeUrl: exchangeServer.url,
      keyLabel: "FreeCode test",
      limit: 5,
      log: () => {},
      timeoutMs: 5_000,
      openUrl: async (url) => {
        capturedAuthUrl = url;
        const parsed = new URL(url);
        const callback = new URL(parsed.searchParams.get("callback_url") ?? "");
        const state = parsed.searchParams.get("state") ?? "";
        assert.equal(callback.hostname, "127.0.0.1");
        const wrongState = new URL(callback);
        wrongState.searchParams.set("code", "ignored");
        wrongState.searchParams.set("state", "wrong");
        wrongStateStatus = (await fetch(wrongState)).status;
        callback.searchParams.set("code", "loopback-code");
        callback.searchParams.set("state", state);
        const response = await fetch(callback);
        callbackStatus = response.status;
        assert.match(await response.text(), /Signed in to OpenRouter/);
        return true;
      },
    });
    assert.equal(result.mode, "loopback");
    assert.equal(result.key, "sk-or-loopback");
    assert.equal(result.authUrl, capturedAuthUrl);
    assert.equal(callbackStatus, 200);
    assert.equal(wrongStateStatus, 400);
    const auth = new URL(capturedAuthUrl);
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.equal(auth.searchParams.get("key_label"), "FreeCode test");
    assert.equal(auth.searchParams.get("limit"), "5");
    assert.equal(auth.searchParams.get("callback_url")?.endsWith("/callback"), true);
    receivedVerifier = exchangeBodies[0]?.code_verifier as string | undefined;
    assert.equal(exchangeBodies[0]?.code, "loopback-code");
    assert.equal(exchangeBodies[0]?.code_challenge_method, "S256");
    assert.equal(
      await codeChallengeForVerifier(receivedVerifier ?? ""),
      auth.searchParams.get("code_challenge"),
    );
    await waitForCondition(() => exchangeBodies.length === 1);
  });

  it("reports callback errors and times out with a clear message", async () => {
    exchangeBodies.length = 0;
    let errorStatus = 0;
    await assert.rejects(
      () =>
        obtainOpenRouterKey({
          authUrl: "http://auth.test/auth",
          exchangeUrl: exchangeServer.url,
          log: () => {},
          timeoutMs: 5_000,
          openUrl: async (url) => {
            const parsed = new URL(url);
            const callback = new URL(parsed.searchParams.get("callback_url") ?? "");
            callback.searchParams.set("error", "access_denied");
            callback.searchParams.set("state", parsed.searchParams.get("state") ?? "");
            const response = await fetch(callback);
            errorStatus = response.status;
            return true;
          },
        }),
      /OpenRouter authorization failed: access_denied/,
    );
    assert.equal(errorStatus, 400);
    assert.equal(exchangeBodies.length, 0);

    await assert.rejects(
      () =>
        obtainOpenRouterKey({
          authUrl: "http://auth.test/auth",
          exchangeUrl: exchangeServer.url,
          log: () => {},
          timeoutMs: 40,
          openUrl: () => true,
        }),
      /OpenRouter sign-in timed out/,
    );
  });

  it("supports manual headless flows via prompt callback and stdin", async () => {
    exchangeBodies.length = 0;
    responseKey = "sk-or-manual";
    const prompted = await obtainOpenRouterKey({
      manual: true,
      authUrl: "http://auth.test/auth",
      exchangeUrl: exchangeServer.url,
      promptForCode: async (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.get("callback_url"), null);
        assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
        return "http://localhost/callback?code=manual-callback";
      },
    });
    assert.equal(prompted.key, "sk-or-manual");
    assert.equal(prompted.mode, "manual");
    assert.equal(exchangeBodies[0]?.code, "manual-callback");

    exchangeBodies.length = 0;
    const output = new MemoryWritable();
    const input = Readable.from(["manual-typed-code\n"]);
    const typed = await obtainOpenRouterKey({
      manual: true,
      authUrl: "http://auth.test/auth",
      exchangeUrl: exchangeServer.url,
      input,
      output,
    });
    assert.equal(typed.key, "sk-or-manual");
    assert.match(output.text(), /Open this URL in your browser/);
    assert.match(output.text(), /http:\/\/auth\.test\/auth\?code_challenge=/);
    assert.match(output.text(), /Paste the authorization code/);
    assert.equal(exchangeBodies[0]?.code, "manual-typed-code");
  });
});

describe("provider account config management", () => {
  let tempDir: string;
  let env: Record<string, string | undefined>;
  let configDir: string;
  let configPath: string;

  before(async () => {
    tempDir = await makeTempDir("freecode-auth-");
    configDir = path.join(tempDir, "config");
    configPath = path.join(configDir, "config.json");
    env = {
      HOME: path.join(tempDir, "home"),
      FREECODE_CONFIG_DIR: configDir,
      FREECODE_DATA_DIR: path.join(tempDir, "data"),
      OPENROUTER_TEAM_KEY: "sk-team-from-env",
    };
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      configPath,
      `${JSON.stringify(
        {
          model: "mock/echo",
          autoApprove: true,
          permission: { bash: "ask" },
          provider: { anthropic: { apiKey: "anthropic-original" } },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  });

  after(async () => {
    await removeTempDir(tempDir);
  });

  it("adds, lists, resolves, and removes multiple accounts while preserving other config", async () => {
    const first = await addProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      apiKey: "sk-or-primary",
    });
    assert.equal(first.savedAs, "primary");
    assert.equal(first.accountCount, 1);
    assert.equal(first.maskedKey, maskSecret("sk-or-primary"));
    assert.equal(first.configPath, configPath);

    const second = await addProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      apiKey: "sk-or-work",
      label: "work",
    });
    assert.equal(second.savedAs, "account");
    assert.equal(second.accountCount, 2);
    assert.equal(second.label, "work");

    const third = await addProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      apiKeyEnv: "OPENROUTER_TEAM_KEY",
      label: "team",
    });
    assert.equal(third.savedAs, "account");
    assert.equal(third.accountCount, 3);
    assert.equal(third.apiKeyEnv, "OPENROUTER_TEAM_KEY");

    const stat = await fs.stat(configPath);
    if (process.platform !== "win32") assert.equal(stat.mode & 0o777, 0o600);
    const stored = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, any>;
    assert.equal(stored.autoApprove, true);
    assert.deepEqual(stored.permission, { bash: "ask" });
    assert.deepEqual(stored.provider.anthropic, { apiKey: "anthropic-original" });
    assert.deepEqual(stored.provider.openrouter, {
      apiKey: "sk-or-primary",
      accounts: [
        { label: "work", apiKey: "sk-or-work" },
        { label: "team", apiKeyEnv: "OPENROUTER_TEAM_KEY" },
      ],
    });

    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          providerId: "openrouter",
          apiKey: "sk-or-work",
        }),
      /already configured/,
    );
    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          providerId: "openrouter",
          apiKeyEnv: "OPENROUTER_TEAM_KEY",
        }),
      /already configured/,
    );
    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          providerId: "openrouter",
          apiKeyEnv: "not valid!",
        }),
      /valid environment variable name/,
    );
    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          providerId: "openrouter",
        }),
      /Provide an API key/,
    );

    const listing = await listProviderAccounts({
      cwd: tempDir,
      env,
      providerId: "openrouter",
    });
    assert.equal(listing.length, 1);
    assert.equal(listing[0]?.id, "openrouter");
    assert.deepEqual(
      listing[0]?.accounts.map((account) => ({
        index: account.index,
        label: account.label,
        source: account.source,
        apiKeyEnv: account.apiKeyEnv,
        maskedKey: account.maskedKey,
      })),
      [
        {
          index: 1,
          label: undefined,
          source: "apiKey",
          apiKeyEnv: undefined,
          maskedKey: maskSecret("sk-or-primary"),
        },
        {
          index: 2,
          label: "work",
          source: "account",
          apiKeyEnv: undefined,
          maskedKey: maskSecret("sk-or-work"),
        },
        {
          index: 3,
          label: "team",
          source: "account",
          apiKeyEnv: "OPENROUTER_TEAM_KEY",
          maskedKey: maskSecret("sk-team-from-env"),
        },
      ],
    );
    const all = await listProviderAccounts({ cwd: tempDir, env });
    assert.deepEqual(
      all.map((item) => item.id).sort(),
      ["anthropic", "openrouter"],
    );

    const removedTeam = await removeProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      selector: "team",
    });
    assert.equal(removedTeam.removed.slot, "account");
    assert.equal(removedTeam.removed.label, "team");
    assert.equal(removedTeam.removed.apiKeyEnv, "OPENROUTER_TEAM_KEY");
    assert.equal(removedTeam.remaining, 2);

    const removedPrimary = await removeProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      selector: "1",
    });
    assert.equal(removedPrimary.removed.slot, "primary");
    assert.equal(removedPrimary.removed.maskedKey, maskSecret("sk-or-primary"));
    assert.equal(removedPrimary.remaining, 1);
    const afterPrimary = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, any>;
    assert.equal(afterPrimary.provider.openrouter.apiKey, undefined);
    assert.equal(afterPrimary.provider.openrouter.accounts.length, 1);

    const removedLast = await removeProviderAccount({
      cwd: tempDir,
      env,
      providerId: "openrouter",
      selector: "1",
    });
    assert.equal(removedLast.removed.label, "work");
    assert.equal(removedLast.remaining, 0);
    const afterLast = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, any>;
    assert.deepEqual(afterLast.provider.openrouter, {});

    await assert.rejects(
      () =>
        removeProviderAccount({
          cwd: tempDir,
          env,
          providerId: "openrouter",
          selector: "1",
        }),
      /no keys stored/,
    );
    await assert.rejects(
      () =>
        removeProviderAccount({
          cwd: tempDir,
          env,
          providerId: "missing",
          selector: "1",
        }),
      /not configured/,
    );
  });

  it("stores environment-referenced primary keys and validates custom providers", async () => {
    const envOnlyPath = path.join(tempDir, "env-only.json");
    const addedEnv = await addProviderAccount({
      cwd: tempDir,
      env,
      configPath: envOnlyPath,
      providerId: "openrouter",
      apiKeyEnv: "OPENROUTER_TEAM_KEY",
    });
    assert.equal(addedEnv.savedAs, "primary");
    const stored = JSON.parse(await fs.readFile(envOnlyPath, "utf8")) as Record<string, any>;
    assert.equal(stored.provider.openrouter.apiKeyEnv, "OPENROUTER_TEAM_KEY");
    const listed = await listProviderAccounts({
      cwd: tempDir,
      env,
      configPath: envOnlyPath,
      providerId: "openrouter",
    });
    assert.equal(listed[0]?.accounts[0]?.source, "apiKeyEnv");
    assert.equal(listed[0]?.accounts[0]?.apiKeyEnv, "OPENROUTER_TEAM_KEY");
    assert.equal(listed[0]?.accounts[0]?.maskedKey, maskSecret("sk-team-from-env"));

    const customPath = path.join(tempDir, "custom.json");
    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          configPath: customPath,
          providerId: "myrelay",
          apiKey: "relay-key",
        }),
      /Unknown provider "myrelay"/,
    );
    await assert.rejects(
      () =>
        addProviderAccount({
          cwd: tempDir,
          env,
          configPath: customPath,
          providerId: "myrelay",
          type: "openai",
          apiKey: "relay-key",
        }),
      /requires --base-url/,
    );
    await addProviderAccount({
      cwd: tempDir,
      env,
      configPath: customPath,
      providerId: "myrelay",
      type: "openai",
      baseURL: "http://127.0.0.1:1234/v1",
      apiKey: "relay-key",
    });
    await addProviderAccount({
      cwd: tempDir,
      env,
      configPath: customPath,
      providerId: "myrelay",
      label: "backup",
      apiKey: "relay-key-2",
    });
    const custom = JSON.parse(await fs.readFile(customPath, "utf8")) as Record<string, any>;
    assert.deepEqual(custom.provider.myrelay, {
      type: "openai",
      baseURL: "http://127.0.0.1:1234/v1",
      apiKey: "relay-key",
      accounts: [{ label: "backup", apiKey: "relay-key-2" }],
    });
    await assert.rejects(
      () =>
        removeProviderAccount({
          cwd: tempDir,
          env,
          configPath: customPath,
          providerId: "myrelay",
          selector: "missing",
        }),
      /No stored account labeled/,
    );
  });

  it("logs in through OAuth and saves the key to config", async () => {
    const loginPath = path.join(tempDir, "login.json");
    const exchange = await startTestHttpServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req)) as { code?: string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ key: body.code === "second" ? "sk-or-login-2" : "sk-or-login-1" }));
    });
    let codeToSend = "first";
    const openUrl = async (url: string): Promise<boolean> => {
      const parsed = new URL(url);
      const callback = new URL(parsed.searchParams.get("callback_url") ?? "");
      callback.searchParams.set("code", codeToSend);
      callback.searchParams.set("state", parsed.searchParams.get("state") ?? "");
      await fetch(callback);
      return true;
    };
    try {
      const first = await loginOpenRouter({
        cwd: tempDir,
        env,
        configPath: loginPath,
        authUrl: "http://auth.test/auth",
        exchangeUrl: exchange.url,
        log: () => {},
        openUrl,
      });
      assert.equal(first.savedAs, "primary");
      assert.equal(first.maskedKey, maskSecret("sk-or-login-1"));
      assert.equal(first.mode, "loopback");
      assert.equal(first.accountCount, 1);

      codeToSend = "second";
      const second = await loginOpenRouter({
        cwd: tempDir,
        env,
        configPath: loginPath,
        label: "work",
        authUrl: "http://auth.test/auth",
        exchangeUrl: exchange.url,
        log: () => {},
        openUrl,
      });
      assert.equal(second.savedAs, "account");
      assert.equal(second.label, "work");
      assert.equal(second.maskedKey, maskSecret("sk-or-login-2"));
      assert.equal(second.accountCount, 2);
      const stored = JSON.parse(await fs.readFile(loginPath, "utf8")) as Record<string, any>;
      assert.deepEqual(stored.provider.openrouter, {
        apiKey: "sk-or-login-1",
        accounts: [{ label: "work", apiKey: "sk-or-login-2" }],
      });
      const listed = await listProviderAccounts({
        cwd: tempDir,
        env,
        configPath: loginPath,
        providerId: "openrouter",
      });
      assert.equal(listed[0]?.accounts.length, 2);
    } finally {
      await exchange.close();
    }
  });
});
