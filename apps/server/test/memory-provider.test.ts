import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { generateEngineMemoryText } from "../src/engine-v2-preview.js";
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
      options: { baseURL: "https://openrouter.example.invalid/v1" },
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
  assert.equal(withLocalKey?.baseUrl, "https://openrouter.example.invalid/v1");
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

test("V2 memory extraction runs through session generate with the system prompt inside the prompt", async () => {
  const calls: Array<{ path: string; init?: { method?: string; body?: unknown; directory?: string } }> = [];
  const text = await generateEngineMemoryText({
    fetchJson: async (path, init) => {
      calls.push({ path, init });
      return { status: 200, json: { data: { text: '{"remember":false}' } } };
    },
  }, {
    directory: "/workspace/project",
    sessionId: "ses_chat",
    prompt: "system prompt\n\nconversation exchange",
  });
  assert.equal(text, '{"remember":false}');
  assert.deepEqual(calls, [{
    path: "/api/session/ses_chat/generate",
    init: { method: "POST", directory: "/workspace/project", body: { prompt: "system prompt\n\nconversation exchange" }, timeoutMs: 25_000 },
  }]);
  await assert.rejects(
    () => generateEngineMemoryText({
      fetchJson: async () => ({ status: 503, json: {} }),
    }, { directory: "/workspace/project", sessionId: "ses_chat", prompt: "prompt" }),
    /Memory extraction model request failed with status 503/,
  );
});
