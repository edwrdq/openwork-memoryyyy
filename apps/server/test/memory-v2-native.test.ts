import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { z } from "zod";
import type { ServerConfig } from "../src/types.js";

const binary = process.env.OPENWORK_TEST_OPENCODE2 ?? "/Applications/OpenWork.app/Contents/Resources/sidecars/opencode2";
const modelInput = z.object({
  stream: z.boolean().optional(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
});
const EXTRACTION_MARKER = "You decide whether a conversation exchange contains something worth remembering long-term";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => record(part) && typeof part.text === "string" ? part.text : "").join("\n");
}

function extractionReply(prompt: string): string {
  if (prompt.includes("forget the deployment notes")) {
    return JSON.stringify({ remember: true, type: "project", topic: "deploy-notes", title: "Deployment notes", summary: "Keep deployment notes", note: "Deployment notes should be kept" });
  }
  if (prompt.includes("remember this: I prefer dark mode")) {
    return JSON.stringify({ remember: true, type: "user", topic: "dark-mode", title: "Dark mode", summary: "Prefers dark mode", note: "Prefers dark mode" });
  }
  if (prompt.includes("customer rollout to January")) {
    return JSON.stringify({ remember: true, type: "project", topic: "launch-plan", title: "Launch plan", summary: "Rollout moved to January", note: "Customer rollout moved to January with the same owners" });
  }
  return JSON.stringify({ remember: false });
}

test("the pinned native engine keeps memory index, saves through session generate, and handles remember/forget", { timeout: 180_000 }, async t => {
  try { await access(binary); } catch { t.skip("needs OpenCode V2 binary; set OPENWORK_TEST_OPENCODE2"); return; }
  const root = await realpath(await mkdtemp(join(tmpdir(), "openwork-memory-native-")));
  const home = join(root, "home");
  const mainDirectory = join(root, "main");
  const rememberDirectory = join(root, "remember");
  const forgetDirectory = join(root, "forget");
  await Promise.all([home, mainDirectory, rememberDirectory, forgetDirectory].map((path) => mkdir(path, { recursive: true })));
  const overrides = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    OPENCODE_CONFIG_DIR: join(home, "config", "opencode"),
    OPENWORK_RUNTIME_DB: join(root, "runtime.sqlite"),
    OPENCODE_DB: join(root, "history.db"),
    OPENWORK_OPENCODE2_BIN: binary,
    OPENWORK_ENGINE_V2_PREVIEW: "1",
    OPENWORK_ENGINE_V2_CHAT: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
  };
  const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  // Existing memory index/topic on disk before the first chat.
  const memoryRoot = join(home, ".openwork", "memory");
  await mkdir(join(memoryRoot, "topics"), { recursive: true });
  await writeFile(join(memoryRoot, "MEMORY.md"), [
    "# Memory",
    "",
    "- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays",
    "",
  ].join("\n"));
  await writeFile(join(memoryRoot, "topics", "deploy-notes.md"), [
    "---",
    "type: project",
    "title: Deployment notes",
    "summary: Production deploys happen on Fridays",
    "createdAt: 2026-12-16T10:00:00.000Z",
    "updatedAt: 2026-12-16T10:00:00.000Z",
    "---",
    "",
    "- Production deploys happen on Fridays after code review",
    "",
  ].join("\n"));

  const modelRequests: string[] = [];
  const extractionPrompts: string[] = [];
  let failure: unknown;
  const frame = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: "memory-native-fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const model = createServer(async (req, res) => {
    try {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const body = modelInput.parse(JSON.parse(text));
      const prompt = body.messages.map((message) => contentText(message.content)).join("\n\n");
      const isExtraction = prompt.includes(EXTRACTION_MARKER);
      modelRequests.push(prompt);
      if (isExtraction) extractionPrompts.push(prompt);
      const reply = isExtraction
        ? extractionReply(prompt)
        : prompt.includes("remember this") || prompt.includes("forget the deployment notes") ? "Done."
          : prompt.includes("customer rollout to January") ? "Noted, the rollout moved to January with the same owners."
            : "Memory checked.";
      if (body.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "memory-native-fixture", object: "chat.completion", created: 1, model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ role: "assistant", content: reply }) + frame({}, "stop") + "data: [DONE]\n\n");
    } catch (error) {
      failure = error;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  cleanup.push(async () => { model.closeAllConnections(); await new Promise<void>((resolve) => model.close(() => resolve())); });

  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "memory-native-client", hostToken: "memory-native-host",
    configPath: join(root, "server.json"), approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
    workspaces: [
      { id: "ws_main", name: "Main", path: mainDirectory, preset: "starter", workspaceType: "local" },
      { id: "ws_remember", name: "Remember", path: rememberDirectory, preset: "starter", workspaceType: "local" },
      { id: "ws_forget", name: "Forget", path: forgetDirectory, preset: "starter", workspaceType: "local" },
    ],
    authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "generated", hostTokenSource: "generated",
    logFormat: "json", logRequests: false,
  };
  const { writeGlobalRuntimeOpencodeConfig } = await import("../src/runtime-opencode-config-store.js");
  await writeGlobalRuntimeOpencodeConfig(config, () => ({
    provider: {
      memory_fixture: {
        name: "Memory fixture",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture-not-a-key" },
        models: { fixture: { name: "Fixture", tool_call: true, limit: { context: 128_000, output: 4_096 } } },
      },
    },
  }));
  const { startServer } = await import("../src/server.js");
  const server = await startServer(config);
  cleanup.push(() => server.stop());
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const request = async (path: string, method = "GET", body?: unknown, timeoutMs = 60_000): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(`${base}${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json: unknown = null;
    if (text) { try { json = JSON.parse(text); } catch { json = text; } }
    return { status: response.status, json };
  };
  const waitFor = async (check: () => Promise<boolean> | boolean, label: string, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  await waitFor(async () => {
    const status = await request("/experimental/engine-v2-preview/status");
    return record(status.json) && status.json.running === true;
  }, "native V2 engine", 90_000);
  await waitFor(async () => {
    const modelResponse = await request(`/workspace/ws_main/opencode2/api/model?location%5Bdirectory%5D=${encodeURIComponent(mainDirectory)}`);
    return record(modelResponse.json) && Array.isArray(modelResponse.json.data)
      && modelResponse.json.data.some((entry) => record(entry) && entry.providerID === "memory_fixture" && entry.id === "fixture");
  }, "mirrored fixture model", 60_000);

  const createSession = async (workspaceId: string, directory: string, title: string) => {
    const created = await request(`/workspace/${workspaceId}/opencode2/api/session`, "POST", {
      title,
      location: { directory },
      model: { providerID: "memory_fixture", id: "fixture" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    });
    assert.ok(created.status === 200 || created.status === 201, JSON.stringify(created));
    const parsed = z.object({ data: z.object({ id: z.string() }) }).parse(created.json);
    return parsed.data.id;
  };
  const send = async (workspaceId: string, sessionId: string, text: string) => {
    const response = await request(`/workspace/${workspaceId}/opencode2/api/session/${sessionId}/prompt`, "POST", { text });
    assert.equal(response.status, 200, JSON.stringify(response));
  };
  const messages = async (workspaceId: string, sessionId: string) => {
    const response = await request(`/workspace/${workspaceId}/opencode2/api/session/${sessionId}/message?order=asc`);
    assert.equal(response.status, 200, JSON.stringify(response));
    return z.object({ data: z.array(z.object({ id: z.string(), type: z.string() }).passthrough()) }).parse(response.json).data;
  };

  // 1. Index is injected into the V2 system context and no messages are added by generate.
  const mainSession = await createSession("ws_main", mainDirectory, "Memory index and automatic save");
  await send("ws_main", mainSession, "When is the deploy Friday?");
  await waitFor(() => modelRequests.some((text) => text.includes("Memory checked.") || text.includes("When is the deploy Friday?")), "index chat inference");
  const indexRequest = modelRequests.find((text) => text.includes("When is the deploy Friday?"));
  assert.ok(indexRequest?.includes("## Memory index"), indexRequest ?? "missing index request");
  assert.ok(indexRequest?.includes("- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays"));
  const afterIndexMessages = await messages("ws_main", mainSession);
  assert.equal(afterIndexMessages.filter((message) => message.type === "user").length, 1);
  assert.equal(afterIndexMessages.filter((message) => message.type === "assistant").length, 1);

  // 2. Automatic save runs through the engine session generate endpoint, using the chat model without adding chat messages.
  await send("ws_main", mainSession, "We decided to move the customer rollout to January with the same owners and a clear plan for launch.");
  await waitFor(async () => {
    const topic = await request("/workspace/ws_main/memory/launch-plan");
    return topic.status === 200;
  }, "automatic memory save through session generate");
  await waitFor(() => extractionPrompts.some((text) => text.includes(EXTRACTION_MARKER) && text.includes("customer rollout to January")), "automatic extraction model request");
  const autoMessages = await messages("ws_main", mainSession);
  assert.equal(autoMessages.filter((message) => message.type === "user" || message.type === "assistant").length, 4, "two turns add two user and two assistant messages only");
  assert.ok(autoMessages.every((message) => !JSON.stringify(message).includes(EXTRACTION_MARKER)), "generate did not add extraction messages to the chat");

  // 3. Remember saves a topic through session generate and does not trigger a second automatic extraction.
  const rememberSession = await createSession("ws_remember", rememberDirectory, "Remember command");
  const beforeRememberExtractions = extractionPrompts.length;
  await send("ws_remember", rememberSession, "remember this: I prefer dark mode");
  await waitFor(async () => (await request("/workspace/ws_remember/memory/dark-mode")).status === 200, "remembered dark-mode topic");
  await delay(600);
  assert.equal(extractionPrompts.length, beforeRememberExtractions + 1, "remember uses one extraction and skips automatic extraction after the turn");
  const rememberMessages = await messages("ws_remember", rememberSession);
  assert.equal(rememberMessages.filter((message) => message.type === "user" || message.type === "assistant").length, 2, "remember chat has only its user and assistant messages");
  assert.ok(rememberMessages.every((message) => !JSON.stringify(message).includes(EXTRACTION_MARKER)));

  // 4. Forget removes the topic and the turn does not run automatic extraction afterwards.
  const seeded = await request("/workspace/ws_forget/memory/deploy-notes", "POST", {
    title: "Deployment notes",
    type: "project",
    body: "- Production deploys happen on Fridays after code review",
  });
  assert.equal(seeded.status, 200, JSON.stringify(seeded));
  const forgetSession = await createSession("ws_forget", forgetDirectory, "Forget command");
  const beforeForgetExtractions = extractionPrompts.length;
  await send("ws_forget", forgetSession, "forget the deployment notes");
  await waitFor(async () => (await request("/workspace/ws_forget/memory/deploy-notes")).status === 404, "forgotten deploy-notes topic");
  await delay(800);
  assert.equal(extractionPrompts.length, beforeForgetExtractions, "forget turn must not invoke automatic extraction");
  const forgetMessages = await messages("ws_forget", forgetSession);
  assert.equal(forgetMessages.filter((message) => message.type === "user" || message.type === "assistant").length, 2, "forget chat has only its user and assistant messages");
  const indexAfterForget = await readFile(join(memoryRoot, "MEMORY.md"), "utf8");
  assert.ok(!indexAfterForget.includes("deploy-notes"));
  if (failure) throw failure;
});
