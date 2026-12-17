import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readEngineMemoryProviders } from "../src/engine-v2-preview.js";
import type { ServerConfig } from "../src/types.js";
import {
  createRuntimeMemoryCompletion,
  resolveMemoryCompletionTarget,
} from "../src/memory/model-completion.js";

async function tempHome(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "openwork-memory-provider-"));
  const home = join(root, "home");
  const configHome = join(home, ".config");
  const dataHome = join(home, ".local", "share");
  await mkdir(join(configHome, "opencode"), { recursive: true });
  await mkdir(join(dataHome, "opencode"), { recursive: true });
  const previous = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    OPENWORK_RUNTIME_DB: process.env.OPENWORK_RUNTIME_DB,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.XDG_DATA_HOME = dataHome;
  process.env.OPENCODE_CONFIG_DIR = join(configHome, "opencode");
  process.env.OPENWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    token: "token",
    hostToken: "host-token",
    approval: { mode: "auto", timeoutMs: 1_000 },
    workspaces: [],
    authorizedRoots: [root],
    readOnly: false,
    configPath: join(root, "server.json"),
  } as ServerConfig;
  return { root, home, configHome, dataHome, config };
}

test("a requested chat model never falls back to another provider", () => {
  const providers = {
    "openwork-free": {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "https://free.example.invalid/v1", apiKey: "free-key" },
      models: { free: { name: "Free" } },
    },
    openrouter: {
      npm: "@openrouter/ai-sdk-provider",
      models: { "openai/gpt-4o": { name: "GPT-4o" } },
    },
  };
  assert.equal(resolveMemoryCompletionTarget({
    providers,
    envValues: new Map(),
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
  }), null);
  assert.equal(resolveMemoryCompletionTarget({
    providers,
    envValues: new Map(),
    model: { providerId: "missing", modelId: "model" },
  }), null);
  const withLocalKey = resolveMemoryCompletionTarget({
    providers,
    envValues: new Map(),
    providerKeys: new Map([["openrouter", "local-key"]]),
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
  });
  assert.equal(withLocalKey?.providerId, "openrouter");
  assert.equal(withLocalKey?.credential, "local-key");
  assert.equal(withLocalKey?.baseUrl, "https://openrouter.ai/api/v1");
});

test("memory completion uses a provider added in the UI and skips when the chat provider is unavailable", async (t) => {
  const { configHome, dataHome, config } = await tempHome(t);
  await writeFile(join(configHome, "opencode", "opencode.json"), JSON.stringify({
    provider: {
      openrouter: {
        npm: "@openrouter/ai-sdk-provider",
        options: { baseURL: "https://openrouter.example.invalid/v1" },
        models: { "openai/gpt-4o": { name: "GPT-4o" } },
      },
      "openwork-free": {
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://free.example.invalid/v1", apiKey: "free-key" },
        models: { free: { name: "Free" } },
      },
    },
  }));
  await writeFile(join(dataHome, "opencode", "auth.json"), JSON.stringify({
    openrouter: { type: "api", key: "openrouter-local-key" },
  }));
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const complete = createRuntimeMemoryCompletion({
    config,
    workspaceId: "ws_test",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ choices: [{ message: { content: '{"remember":false}' } }] });
    },
  });
  const result = await complete({
    system: "sys",
    prompt: "prompt",
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
  });
  assert.equal(result, '{"remember":false}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://openrouter.example.invalid/v1/chat/completions");
  assert.equal(new Headers(calls[0]?.init?.headers).get("authorization"), "Bearer openrouter-local-key");
  const body = JSON.parse(String(calls[0]?.init?.body)) as { model: string };
  assert.equal(body.model, "openai/gpt-4o");

  calls.length = 0;
  await assert.rejects(
    () => complete({ system: "sys", prompt: "prompt", model: { providerId: "missing-provider", modelId: "missing-model" } }),
    /No model provider is available for memory extraction.*Nothing was sent to another provider/s,
  );
  assert.equal(calls.length, 0, "the exchange must not be sent to openwork-free or any other provider");
});

test("memory completion can read the running V2 engine provider catalog without falling back", async (t) => {
  const { config } = await tempHome(t);
  const calls: string[] = [];
  const complete = createRuntimeMemoryCompletion({
    config,
    workspaceId: "ws_test",
    providerCatalog: async () => ({
      openrouter: {
        npm: "@openrouter/ai-sdk-provider",
        options: { baseURL: "https://engine-openrouter.example.invalid/v1", apiKey: "engine-key" },
        models: { "openai/gpt-4o": { name: "GPT-4o" } },
      },
    }),
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer engine-key");
      return Response.json({ choices: [{ message: { content: "saved" } }] });
    },
  });
  assert.equal(await complete({
    system: "sys",
    prompt: "prompt",
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
  }), "saved");
  assert.deepEqual(calls, ["https://engine-openrouter.example.invalid/v1/chat/completions"]);
});

test("the V2 provider catalog exposes provider endpoints, credentials and upstream model ids", async () => {
  const providers = await readEngineMemoryProviders({
    fetchJson: async (path) => {
      if (path === "/api/provider") {
        return {
          status: 200,
          json: { data: [{ id: "openrouter", name: "OpenRouter", package: "@opencode/ai/providers/openrouter", settings: { baseURL: "https://openrouter.example.invalid/v1", apiKey: "catalog-key" } }] },
        };
      }
      if (path === "/api/model") {
        return {
          status: 200,
          json: { data: [{ id: "openai/gpt-4o", modelID: "gpt-4o-upstream", providerID: "openrouter", name: "GPT-4o" }] },
        };
      }
      return { status: 404, json: null };
    },
  }, "/workspace/project");
  assert.deepEqual(providers, {
    openrouter: {
      name: "OpenRouter",
      npm: "@opencode/ai/providers/openrouter",
      options: { baseURL: "https://openrouter.example.invalid/v1", apiKey: "catalog-key" },
      models: { "openai/gpt-4o": { name: "GPT-4o", id: "gpt-4o-upstream" } },
    },
  });
  const target = resolveMemoryCompletionTarget({
    providers: providers ?? {},
    envValues: new Map(),
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
  });
  assert.equal(target?.modelId, "gpt-4o-upstream");
  assert.equal(target?.credential, "catalog-key");
});
