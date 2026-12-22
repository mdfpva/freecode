import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertProviderReady,
  detectDefaultModel,
  mergeConfig,
  providerHasCredentials,
  redactConfig,
  resolveModel,
  resolveProviderConfig,
  expandEnv,
} from "../src/core/config.ts";
import type { FreeCodeConfig } from "../src/core/config.ts";
import { getPreset, parseModelRef, PROVIDER_PRESETS } from "../src/core/models.ts";
import { effectivePermission, resolvePermissionAction } from "../src/core/permissions.ts";
import { createProvider } from "../src/core/provider/index.ts";
import { listModelOptions } from "../src/node/models.ts";

describe("config merging and env expansion", () => {
  it("deep merges provider config and unions instructions", () => {
    const base: FreeCodeConfig = {
      model: "openai/gpt-4.1",
      provider: { openai: { apiKey: "base", models: ["a"] }, custom: { type: "openai", baseURL: "http://x" } },
      permission: { edit: "ask", bash: "deny" },
      instructions: ["A.md", "B.md"],
    };
    const merged = mergeConfig(base, {
      provider: { openai: { apiKey: "override", baseURL: "http://proxy" } },
      permission: { edit: "allow" },
      instructions: ["B.md", "C.md"],
    });
    assert.equal(merged.model, "openai/gpt-4.1");
    assert.equal(merged.provider?.openai?.apiKey, "override");
    assert.equal(merged.provider?.openai?.baseURL, "http://proxy");
    assert.deepEqual(merged.provider?.openai?.models, ["a"]);
    assert.equal(merged.provider?.custom?.baseURL, "http://x");
    assert.deepEqual(merged.permission, { edit: "allow", bash: "deny" });
    assert.deepEqual(merged.instructions, ["A.md", "B.md", "C.md"]);
    // Original objects are untouched.
    assert.equal(base.provider?.openai?.apiKey, "base");
    assert.deepEqual(base.permission, { edit: "ask", bash: "deny" });
  });

  it("expands ${VAR} references and replaces missing vars with empty string", () => {
    const env = { HOST: "http://localhost:1234", KEY: "secret" };
    assert.equal(expandEnv("${HOST}/v1", env), "http://localhost:1234/v1");
    assert.equal(expandEnv("Bearer ${KEY}", env), "Bearer secret");
    assert.equal(expandEnv("${MISSING}x", env), "x");
    assert.equal(expandEnv(undefined, env), undefined);
  });
});

describe("provider resolution", () => {
  it("resolves preset providers with defaults and env keys", () => {
    const resolved = resolveProviderConfig({}, "openai", { OPENAI_API_KEY: "sk-test" });
    assert.equal(resolved.type, "openai");
    assert.equal(resolved.baseURL, "https://api.openai.com/v1");
    assert.equal(resolved.apiKey, "sk-test");
    assert.equal(resolved.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(resolved.defaultModel, "gpt-4.1");
    assert.equal(providerHasCredentials(resolved), true);
    assert.doesNotThrow(() => assertProviderReady(resolved));
  });

  it("reports missing credentials for presets and allows keyless providers", () => {
    const openai = resolveProviderConfig({}, "openai", {});
    assert.equal(openai.apiKey, undefined);
    assert.equal(providerHasCredentials(openai), false);
    assert.throws(() => assertProviderReady(openai), /OPENAI_API_KEY/);

    const ollama = resolveProviderConfig({}, "ollama", {});
    assert.equal(providerHasCredentials(ollama), true);

    const mock = resolveProviderConfig({}, "mock", {});
    assert.equal(mock.isMock, true);
    assert.equal(providerHasCredentials(mock), true);
  });

  it("supports custom providers, env-expanded URLs and headers, and rejects invalid definitions", () => {
    const config: FreeCodeConfig = {
      provider: {
        local: {
          type: "openai",
          baseURL: "${LLM_HOST}/v1/",
          apiKey: "${LLM_KEY}",
          headers: { "X-Title": "${TITLE}" },
          models: ["m1", "m2"],
          defaultModel: "m2",
        },
      },
    };
    const resolved = resolveProviderConfig(config, "local", {
      LLM_HOST: "http://127.0.0.1:8080",
      LLM_KEY: "k",
      TITLE: "FreeCode",
    });
    assert.equal(resolved.baseURL, "http://127.0.0.1:8080/v1");
    assert.equal(resolved.apiKey, "k");
    assert.deepEqual(resolved.headers, { "X-Title": "FreeCode" });
    assert.equal(resolved.defaultModel, "m2");
    assert.deepEqual(resolved.models, ["m1", "m2"]);
    assert.equal(providerHasCredentials(resolved), true);

    assert.throws(
      () => resolveProviderConfig({ provider: { bad: { baseURL: "http://x" } } }, "bad", {}),
      /must set "type"/,
    );
    assert.throws(() => resolveProviderConfig({}, "nope", {}), /Unknown provider/);
  });

  it("parses model refs by splitting on the first slash", () => {
    assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet-4.5"), {
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4.5",
    });
    assert.deepEqual(parseModelRef(" mock/echo "), { provider: "mock", model: "echo" });
    assert.throws(() => parseModelRef("no-slash"), /provider\/model/);
    assert.throws(() => parseModelRef("/leading"), /provider\/model/);
    assert.throws(() => parseModelRef("trailing/"), /provider\/model/);
  });

  it("detects default models in priority order", () => {
    assert.equal(detectDefaultModel({ model: "mock/echo" }, { ANTHROPIC_API_KEY: "a" }), "mock/echo");
    assert.equal(detectDefaultModel({}, { FREECODE_MODEL: "mock/echo", OPENAI_API_KEY: "k" }), "mock/echo");
    assert.equal(
      detectDefaultModel({}, { OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "a" }),
      "anthropic/claude-sonnet-4-5-20250929",
    );
    assert.equal(detectDefaultModel({}, { OPENAI_API_KEY: "k" }), "openai/gpt-4.1");
    assert.equal(detectDefaultModel({}, { OLLAMA_HOST: "http://localhost:11434" }), "ollama/llama3.2");
    assert.equal(detectDefaultModel({}, {}), undefined);
    assert.equal(
      detectDefaultModel({ provider: { local: { type: "openai", baseURL: "http://x", defaultModel: "mine" } } }, {}),
      "local/mine",
    );
    assert.equal(
      detectDefaultModel({ provider: { deepseek: { apiKey: "k", defaultModel: "deepseek-reasoner" } } }, {}),
      "deepseek/deepseek-reasoner",
    );
  });

  it("resolves models and creates providers with clear errors", () => {
    const resolved = resolveModel({}, "mock/echo", {});
    assert.equal(resolved.ref, "mock/echo");
    assert.equal(resolved.provider, "mock");
    assert.equal(resolved.model, "echo");
    const provider = createProvider(resolved.providerConfig);
    assert.equal(provider.id, "mock");

    assert.throws(() => resolveModel({}, undefined, {}), /No model configured/);
    const openaiNoKey = resolveModel({}, "openai/gpt-4.1", {});
    assert.throws(() => createProvider(openaiNoKey.providerConfig), /requires an API key/);
    const anthropic = resolveModel({}, "anthropic/claude-x", { ANTHROPIC_API_KEY: "k" });
    assert.equal(anthropic.provider, "anthropic");
    assert.equal(createProvider(anthropic.providerConfig).id, "anthropic");
  });

  it("resolves multiple provider accounts with labels, env refs, dedupe, and precedence", () => {
    const config: FreeCodeConfig = {
      provider: {
        relay: {
          type: "openai",
          baseURL: "http://relay.local/v1",
          apiKey: "primary-key",
          accounts: [
            { label: "work", apiKey: "second-key" },
            { label: "env-account", apiKeyEnv: "RELAY_BACKUP_KEY" },
            { label: "dup", apiKey: "primary-key" },
            { label: "missing-env", apiKeyEnv: "UNSET_RELAY_KEY" },
            { label: "expanded", apiKey: "${RELAY_EXPANDED_KEY}" },
          ],
        },
      },
    };
    const resolved = resolveProviderConfig(config, "relay", {
      RELAY_BACKUP_KEY: "third-key",
      RELAY_EXPANDED_KEY: "fourth-key",
    });
    assert.equal(resolved.apiKey, "primary-key");
    assert.deepEqual(
      resolved.accounts.map((account) => [account.label, account.apiKey, account.source, account.accountIndex]),
      [
        [undefined, "primary-key", "apiKey", undefined],
        ["work", "second-key", "account", 0],
        ["env-account", "third-key", "account", 1],
        ["expanded", "fourth-key", "account", 4],
      ],
    );
    assert.equal(providerHasCredentials(resolved), true);

    const envOnly = resolveProviderConfig(
      { provider: { relay: { type: "openai", baseURL: "http://x", accounts: [{ apiKeyEnv: "ONLY_KEY" }] } } },
      "relay",
      { ONLY_KEY: "from-env" },
    );
    assert.equal(envOnly.apiKey, "from-env");
    assert.equal(envOnly.accounts.length, 1);
    assert.equal(envOnly.accounts[0]?.source, "account");
    assert.equal(
      detectDefaultModel(
        { provider: { openai: { accounts: [{ apiKey: "acct-key" }], defaultModel: "gpt-4.1" } } },
        {},
      ),
      "openai/gpt-4.1",
    );
  });

  it("redacts secrets without mutating the source config", () => {
    const config: FreeCodeConfig = {
      provider: {
        openai: { apiKey: "sk-secret", accounts: [{ label: "backup", apiKey: "sk-backup" }] },
        local: { type: "openai", baseURL: "http://x", apiKey: "other" },
      },
      server: { token: "server-token" },
    };
    const redacted = redactConfig(config);
    assert.equal(redacted.provider?.openai?.apiKey, "***");
    assert.equal(redacted.provider?.openai?.accounts?.[0]?.apiKey, "***");
    assert.equal(redacted.provider?.openai?.accounts?.[0]?.label, "backup");
    assert.equal(redacted.provider?.local?.apiKey, "***");
    assert.equal(redacted.server?.token, "***");
    assert.equal(config.provider?.openai?.apiKey, "sk-secret");
    assert.equal(config.server?.token, "server-token");
  });
});

describe("permissions, presets, and model listing", () => {
  it("resolves permissions by tool, kind, and fallback default", () => {
    assert.equal(resolvePermissionAction(undefined, "read", "read"), "allow");
    assert.equal(resolvePermissionAction(undefined, "write", "edit"), "ask");
    assert.equal(resolvePermissionAction({ edit: "deny" }, "write", "edit"), "deny");
    assert.equal(resolvePermissionAction({ write: "allow", edit: "deny" }, "write", "edit"), "allow");
    assert.equal(resolvePermissionAction({ bash: "allow" }, "bash", "bash"), "allow");
  });

  it("applies auto-approve and plan mode rules", () => {
    assert.equal(effectivePermission({}, "write", "edit"), "ask");
    assert.equal(effectivePermission({}, "write", "edit", { autoApprove: true }), "allow");
    assert.equal(effectivePermission({ write: "deny" }, "write", "edit", { autoApprove: true }), "deny");
    assert.equal(effectivePermission({}, "write", "edit", { autoApprove: true, planMode: true }), "deny");
    assert.equal(effectivePermission({}, "bash", "bash", { planMode: true }), "deny");
    assert.equal(effectivePermission({}, "read", "read", { planMode: true }), "allow");
    assert.equal(effectivePermission({ bash: "allow" }, "bash", "bash", { planMode: true }), "deny");
    assert.equal(effectivePermission({ webfetch: "allow" }, "webfetch", "webfetch", { planMode: true }), "allow");
  });

  it("ships presets for major providers plus mock", () => {
    for (const id of ["anthropic", "openai", "openrouter", "deepseek", "groq", "mistral", "xai", "ollama", "mock"]) {
      const preset = getPreset(id);
      assert.ok(preset, `missing preset ${id}`);
      assert.ok(preset!.defaultModel);
      assert.ok(preset!.models.includes(preset!.defaultModel!));
    }
    assert.equal(Object.keys(PROVIDER_PRESETS).length >= 9, true);
  });

  it("lists model options with availability and default markers", () => {
    const config: FreeCodeConfig = {
      model: "mock/echo",
      provider: { local: { type: "openai", baseURL: "http://x", models: ["mine"] } },
    };
    const options = listModelOptions(config, { OPENAI_API_KEY: "k" });
    const mock = options.find((option) => option.ref === "mock/echo");
    assert.equal(mock?.available, true);
    assert.equal(mock?.isDefault, true);
    const openai = options.find((option) => option.ref === "openai/gpt-4.1");
    assert.equal(openai?.available, true);
    assert.equal(openai?.isDefault, false);
    const anthropic = options.find((option) => option.ref === "anthropic/claude-sonnet-4-5-20250929");
    assert.equal(anthropic?.available, false);
    assert.equal(anthropic?.apiKeyEnv, "ANTHROPIC_API_KEY");
    const local = options.find((option) => option.ref === "local/mine");
    assert.equal(local?.source, "custom");
    assert.equal(local?.available, true);
  });
});
