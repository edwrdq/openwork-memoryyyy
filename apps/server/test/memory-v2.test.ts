import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { renderOpencodeV2Config } from "../src/managed-opencode-v2.js";
import { createV2ContextBridge } from "../src/opencode-v2-context-bridge.js";
import contextPlugin from "../src/opencode-plugins/openwork-context-v2.js";

type HostCall = { method: string; path: string; query: string; body?: Record<string, unknown> };
type Tool = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options: { codemode: boolean };
  execute(input: unknown, call: { signal: AbortSignal; sessionID: string }): Promise<{ content: Array<{ type: "text"; text: string }> }>;
};
type ContextEvent = {
  sessionID: string;
  model?: { providerID: string; id: string };
  system?: unknown[];
  messages?: unknown[];
  tools?: Record<string, unknown>;
};

const deployTopic = {
  slug: "deploy-notes",
  title: "Deployment notes",
  type: "project",
  summary: "Production deploys happen on Fridays",
  sensitive: false,
  createdAt: "2026-12-16T10:00:00.000Z",
  updatedAt: "2026-12-16T10:00:00.000Z",
  path: "topics/deploy-notes.md",
};
const healthTopic = {
  slug: "health",
  title: "Health notes",
  type: "user",
  summary: "Takes medication daily",
  sensitive: true,
  createdAt: "2026-12-16T10:00:00.000Z",
  updatedAt: "2026-12-16T10:00:00.000Z",
  path: "topics/health.md",
};

function createHostState(directory: string) {
  return {
    enabled: true,
    includeSensitive: false,
    directory,
    indexContent: "- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays\n- [health](topics/health.md): Takes medication daily",
    topics: [deployTopic, healthTopic],
    extractOutcome: { outcome: { remembered: true, skipped: null, topic: "deploy-notes", title: "Deployment notes", type: "project", note: "Production deploys happen on Fridays" } } as Record<string, unknown>,
    nativeMessages: [
      { id: "msg_user", type: "user", text: "We decided to move the customer rollout to January with the same owners.", time: { created: 1 } },
      { id: "msg_assistant", type: "assistant", model: { providerID: "openrouter", id: "openai/gpt-4o" }, content: [{ type: "text", text: "Noted, the rollout moved to January with the same owners." }], time: { created: 2 } },
    ] as unknown[],
    sessionMessages: [
      { id: "msg_other_1", type: "user", text: "We decided to deploy on Friday after review.", time: { created: 1 } },
    ] as unknown[],
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "openwork-memory-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "project");
  const state = createHostState(directory);
  const calls: HostCall[] = [];
  const hostRequest = async (path: string, init?: RequestInit): Promise<unknown> => {
    const url = new URL(path, "http://openwork.host");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string" && init.body) body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ method, path: url.pathname, query: url.search, ...(body ? { body } : {}) });
    const p = url.pathname;
    if (method === "GET" && p === "/managed-policy/memory") return { enabled: state.enabled };
    if (method === "GET" && p === "/workspaces") return { items: [{ id: "ws_test", name: "Test", path: directory }] };
    if (method === "GET" && p === "/workspace/ws_test/memory") {
      return {
        topics: state.topics,
        settings: { includeSensitive: state.includeSensitive },
        index: { content: state.indexContent, lineCount: 2, byteLength: state.indexContent.length, maxLines: 200, maxBytes: 25_600, truncated: false, overCap: false, overLines: false, overBytes: false },
      };
    }
    if (method === "GET" && p === "/workspace/ws_test/memory/search") {
      const query = url.searchParams.get("q") ?? "";
      if (!query.toLowerCase().includes("deploy")) return { ok: true, query, results: [] };
      return {
        ok: true,
        query,
        results: [
          { source: "topic", path: "topics/deploy-notes.md", topic: "deploy-notes", title: "Deployment notes", type: "project", snippet: "Production deploys happen on Fridays", score: 7 },
          { source: "transcript", path: "transcripts/chat-1.md", title: "chat-1", snippet: "We agreed the Friday launch needs review.", score: 2 },
        ],
      };
    }
    if (method === "GET" && p === "/workspace/ws_test/memory/deploy-notes") {
      return { topic: deployTopic, body: "- Production deploys happen on Fridays after code review" };
    }
    if (method === "POST" && p === "/workspace/ws_test/memory/extract") return state.extractOutcome;
    if (method === "POST" && p === "/workspace/ws_test/memory/forget") return { ok: true, deleted: true, topic: "deploy-notes" };
    if (method === "POST" && p.startsWith("/workspace/ws_test/memory/")) {
      return { ok: true, topic: { ...deployTopic, slug: p.split("/").pop() ?? "memory" }, body: "", created: true, changed: true, consolidated: false, indexOverCap: false, indexOverLines: false, indexOverBytes: false, hint: null };
    }
    if (method === "GET" && p === "/workspace/ws_test/opencode2/api/session") {
      return { data: [{ id: "ses_other", title: "Deployment decisions", location: { directory }, time: { created: 10, updated: 20 } }], cursor: { next: null } };
    }
    if (method === "GET" && p === "/workspace/ws_test/opencode2/api/session/ses_1/message") {
      return { data: state.nativeMessages, cursor: { next: null } };
    }
    if (method === "GET" && p === "/workspace/ws_test/opencode2/api/session/ses_other/message") {
      return { data: state.sessionMessages, cursor: { next: null } };
    }
    if (method === "GET" && p === "/experimental/connect/skills") return { skills: [] };
    if (method === "GET" && p === "/experimental/mcp-skills") return { skills: [] };
    if (method === "GET" && p === "/experimental/connect/agents") return { agents: [] };
    if (p.startsWith("/experimental/")) return {};
    throw new Error(`Unexpected host request ${method} ${p}`);
  };
  const bridge = await createV2ContextBridge(hostRequest);
  t.after(() => bridge.close());
  const rendered = renderOpencodeV2Config({
    providers: [],
    skills: [],
    contextTools: { url: bridge.url, token: bridge.token },
    contextPluginDirectory: "/fixture/context-plugin",
  });
  const plugins = Array.isArray(rendered.plugins) ? rendered.plugins : [];
  const registered = plugins.find((entry): entry is { package: string; options: Record<string, unknown> } =>
    typeof entry === "object" && entry !== null && "options" in entry && (entry as { options?: { url?: unknown } }).options?.url === bridge.url);
  assert.ok(registered, "expected the renderer to register the V2 context plugin with the bridge");
  assert.equal(registered.options.token, bridge.token);

  const contextHooks: Array<(event: ContextEvent) => Promise<void> | void> = [];
  const toolAfterHooks: Array<(event: Record<string, unknown>) => Promise<void> | void> = [];
  const tools = new Map<string, Tool>();
  const pendingEvents: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];
  const event = {
    subscribe({ signal }: { types: readonly string[]; signal: AbortSignal }) {
      return {
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            const next = pendingEvents.shift();
            if (next) { yield next; continue; }
            await new Promise<void>((resolve) => {
              const wake = () => resolve();
              waiters.push(wake);
              signal.addEventListener("abort", wake, { once: true });
            });
          }
        },
      };
    },
  };
  const emitEvent = (value: Record<string, unknown>) => {
    pendingEvents.push(value);
    for (const wake of waiters.splice(0)) wake();
  };
  const stop = await contextPlugin.setup({
    options: registered.options as never,
    location: { directory },
    session: {
      async get() { return { model: { providerID: "openrouter", id: "openai/gpt-4o" } }; },
      async context() { return state.nativeMessages; },
      async hook(name: string, callback: unknown) {
        if (name === "context") contextHooks.push(callback as (event: ContextEvent) => Promise<void> | void);
        return { async dispose() {} };
      },
    },
    tool: {
      async transform(callback: (editor: { add(tool: Tool): void; update?(id: string, edit: (tool: unknown) => void): void; list(): readonly unknown[] }) => void) {
        callback({
          add: (tool) => { tools.set(tool.name, tool); },
          update: () => {},
          list: () => [],
        });
        return { async dispose() {} };
      },
      async hook(name: string, callback: unknown) {
        if (name === "execute.after") toolAfterHooks.push(callback as (event: Record<string, unknown>) => Promise<void> | void);
        return { async dispose() {} };
      },
    },
    skill: { async transform() { return { async dispose() {} }; }, async reload() {} },
    event,
  } as never);
  t.after(async () => { await stop(); });

  const fireContext = async (input: { sessionID?: string; model?: { providerID: string; id: string }; messages?: unknown[]; system?: unknown[] }) => {
    const eventValue: ContextEvent = {
      sessionID: input.sessionID ?? "ses_1",
      model: input.model ?? { providerID: "openrouter", id: "openai/gpt-4o" },
      system: input.system ?? [{ type: "text", text: "base" }],
      messages: input.messages ?? [],
      tools: {},
    };
    for (const hook of contextHooks) await hook(eventValue);
    return eventValue;
  };
  const waitFor = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (check()) return;
      await delay(10);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  return { root, directory, state, calls, tools, fireContext, emitEvent, toolAfterHooks, waitFor };
}

function memoryCalls(calls: HostCall[], method: string, path: string) {
  return calls.filter((call) => call.method === method && call.path === path);
}

test("V2 context injects the capped memory index and hides sensitive pointers", async (t) => {
  const f = await fixture(t);
  const lines = [
    "- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays",
    "- [health](topics/health.md): Takes medication daily",
  ];
  for (let index = 0; index < 220; index += 1) lines.push(`filler line ${index}`);
  f.state.indexContent = lines.join("\n");
  const event = await f.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "When is the deploy Friday?" }] }] });
  const text = event.system?.map((part) => (part as { text?: string }).text ?? "").join("\n") ?? "";
  assert.ok(text.includes("## Memory index"));
  assert.ok(text.includes("- [deploy-notes](topics/deploy-notes.md):"));
  assert.ok(!text.includes("topics/health.md"));
  assert.ok(text.includes("filler line 197"));
  assert.ok(!text.includes("filler line 198"));

  f.state.includeSensitive = true;
  const sensitive = await f.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "health notes" }] }] });
  const sensitiveText = sensitive.system?.map((part) => (part as { text?: string }).text ?? "").join("\n") ?? "";
  assert.ok(sensitiveText.includes("topics/health.md"));
});

test("V2 offers memory_read and memory_search and searches topics, transcripts and sessions", async (t) => {
  const f = await fixture(t);
  const readTool = f.tools.get("memory_read");
  const searchTool = f.tools.get("memory_search");
  assert.ok(readTool);
  assert.ok(searchTool);
  assert.equal(readTool.options.codemode, false);
  const readBody = JSON.parse((await readTool.execute({ topic: "deploy-notes" }, { signal: AbortSignal.timeout(5_000), sessionID: "ses_1" })).content[0]?.text ?? "") as { ok: boolean; topic: string; body: string };
  assert.equal(readBody.ok, true);
  assert.equal(readBody.topic, "deploy-notes");
  assert.match(readBody.body, /Fridays after code review/);

  const search = JSON.parse(await searchTool.execute({ query: "deploy Friday", limit: 5 }, { signal: AbortSignal.timeout(5_000), sessionID: "ses_1" }).then((result) => result.content[0]?.text ?? "")) as {
    ok: boolean;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(search.ok, true);
  assert.ok(search.results.some((result) => result.source === "topic" && result.topic === "deploy-notes"));
  assert.ok(search.results.some((result) => result.path === "transcripts/chat-1.md"));
  const sessionHit = search.results.find((result) => result.sessionId === "ses_other");
  assert.ok(sessionHit, JSON.stringify(search.results));
  assert.equal(sessionHit?.source, "transcript");
});

test("V2 remember saves a topic and forget removes one", async (t) => {
  const f = await fixture(t);
  await f.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "remember this: I prefer dark mode" }] }] });
  const extracts = memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract");
  assert.equal(extracts.length, 1);
  assert.equal(extracts[0]?.body?.force, true);
  assert.match(String(extracts[0]?.body?.exchange ?? ""), /remember this: I prefer dark mode/);
  assert.deepEqual(extracts[0]?.body?.model, { providerId: "openrouter", modelId: "openai/gpt-4o" });
  assert.equal(extracts[0]?.body?.engine, "v2");

  f.calls.length = 0;
  f.state.extractOutcome = { outcome: { remembered: false, skipped: "model_unavailable" } };
  await f.fireContext({ sessionID: "ses_2", messages: [{ role: "user", content: [{ type: "text", text: "remember this: I prefer green tea" }] }] });
  const fallbacks = memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/i-prefer-green-tea");
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0]?.body?.note, "I prefer green tea");

  f.calls.length = 0;
  await f.fireContext({ sessionID: "ses_3", messages: [{ role: "user", content: [{ type: "text", text: "forget the deployment notes" }] }] });
  const forgets = memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/forget");
  assert.equal(forgets.length, 1);
  assert.equal(forgets[0]?.body?.target, "the deployment notes");
  assert.equal(memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract").length, 0);
});

test("V2 session end automatically saves a meaningful exchange once with the chat model", async (t) => {
  const f = await fixture(t);
  await f.fireContext({
    messages: [{
      role: "user",
      content: [{ type: "text", text: "We decided to move the customer rollout to January with the same owners and a clear plan." }],
    }],
  });
  for (const hook of f.toolAfterHooks) {
    await hook({ tool: "bash", sessionID: "ses_1", id: "call_1", status: "completed", result: { title: "./deploy" } });
  }
  f.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await f.waitFor(() => memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract").length === 1, "automatic memory extraction");
  const first = memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract");
  assert.equal(first.length, 1);
  const exchange = String(first[0]?.body?.exchange ?? "");
  assert.match(exchange, /User: We decided to move the customer rollout to January/);
  assert.match(exchange, /Assistant: Noted, the rollout moved to January with the same owners\./);
  assert.match(exchange, /Tools used:/);
  assert.match(exchange, /bash: \.\/deploy/);
  assert.equal(first[0]?.body?.sessionId, "ses_1");
  assert.deepEqual(first[0]?.body?.model, { providerId: "openrouter", modelId: "openai/gpt-4o" });
  assert.equal(first[0]?.body?.engine, "v2");

  f.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await delay(100);
  assert.equal(memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract").length, 1);
});

test("V2 automatic extraction skips turns that were remember or forget commands", async (t) => {
  const f = await fixture(t);
  await f.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "remember this: I prefer dark mode" }] }] });
  assert.equal(memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract").length, 1);
  f.state.nativeMessages = [
    { id: "msg_remember_user", type: "user", text: "remember this: I prefer dark mode", time: { created: 1 } },
    { id: "msg_remember_assistant", type: "assistant", content: [{ type: "text", text: "Saved." }], time: { created: 2 } },
  ];
  f.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await delay(100);
  assert.equal(memoryCalls(f.calls, "POST", "/workspace/ws_test/memory/extract").length, 1, "remember must already have saved; automatic extraction must not run");

  const forgetFixture = await fixture(t);
  await forgetFixture.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "forget the deployment notes" }] }] });
  forgetFixture.state.nativeMessages = [
    { id: "msg_forget_user", type: "user", text: "forget the deployment notes", time: { created: 1 } },
    { id: "msg_forget_assistant", type: "assistant", content: [{ type: "text", text: "Forgotten." }], time: { created: 2 } },
  ];
  forgetFixture.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await delay(100);
  assert.equal(memoryCalls(forgetFixture.calls, "POST", "/workspace/ws_test/memory/extract").length, 0);
});

test("V2 memory stays off when the feature flag is off", async (t) => {
  const f = await fixture(t);
  f.state.enabled = false;
  f.calls.length = 0;
  const event = await f.fireContext({ messages: [{ role: "user", content: [{ type: "text", text: "remember this: I prefer dark mode" }] }] });
  assert.deepEqual(event.system, [{ type: "text", text: "base" }]);
  const read = JSON.parse((await f.tools.get("memory_read")!.execute({ topic: "deploy-notes" }, { signal: AbortSignal.timeout(5_000), sessionID: "ses_1" })).content[0]?.text ?? "") as { ok: boolean; code?: string };
  const search = JSON.parse((await f.tools.get("memory_search")!.execute({ query: "deploy" }, { signal: AbortSignal.timeout(5_000), sessionID: "ses_1" })).content[0]?.text ?? "") as { ok: boolean; code?: string };
  assert.equal(read.ok, false);
  assert.equal(read.code, "memory_disabled");
  assert.equal(search.ok, false);
  assert.equal(search.code, "memory_disabled");
  f.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
  await delay(50);
  const memoryHostCalls = f.calls.filter((call) => call.path === "/managed-policy/memory" || call.path.startsWith("/workspace/ws_test/memory"));
  assert.deepEqual(memoryHostCalls.map((call) => `${call.method} ${call.path}`), ["GET /managed-policy/memory"]);
});
