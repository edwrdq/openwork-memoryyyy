import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { OpenWorkMemory } from "../src/opencode-plugins/openwork-memory.js";

type RecordedCall = { method: string; path: string; query: string; body?: Record<string, unknown> };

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

function createFakeServer() {
  const calls: RecordedCall[] = [];
  const state = {
    enabled: true,
    includeSensitive: false,
    indexContent: "- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays\n- [health](topics/health.md): Takes medication daily",
    topics: [deployTopic, healthTopic],
    extractOutcome: { outcome: { remembered: true, skipped: null, topic: "test-topic", title: "Test topic", type: "project", note: "Test note" } },
    sessionMessages: [
      {
        info: { id: "msg_user", sessionID: "ses_1", role: "user", time: { created: 1 } },
        parts: [{ type: "text", text: "We decided to move the customer rollout to January." }],
      },
      {
        info: { id: "msg_assistant", sessionID: "ses_1", role: "assistant", time: { created: 2 } },
        parts: [{ type: "text", text: "Noted, the rollout moved to January with the same owners." }],
      },
    ] as unknown[],
  };

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = init?.method ?? "GET";
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string" && init.body) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    calls.push({ method, path: url.pathname, query: url.search, ...(body ? { body } : {}) });
    const path = url.pathname;
    if (method === "GET" && path === "/managed-policy/memory") return Response.json({ enabled: state.enabled });
    if (method === "GET" && path === "/workspaces") {
      return Response.json({ items: [{ id: "ws_test", name: "Test", path: "/workspace/project" }] });
    }
    if (method === "GET" && path === "/workspace/ws_test/memory") {
      return Response.json({
        topics: state.topics,
        settings: { includeSensitive: state.includeSensitive },
        index: { content: state.indexContent, lineCount: 2, byteLength: state.indexContent.length, maxLines: 200, maxBytes: 25600, truncated: false, overCap: false, overLines: false, overBytes: false },
      });
    }
    if (method === "GET" && path === "/workspace/ws_test/memory/search") {
      const query = url.searchParams.get("q") ?? "";
      if (!query.toLowerCase().includes("deploy")) return Response.json({ ok: true, query, results: [] });
      return Response.json({
        ok: true,
        query,
        results: [
          { source: "topic", path: "topics/deploy-notes.md", topic: "deploy-notes", title: "Deployment notes", type: "project", snippet: "Production deploys happen on Fridays", score: 7 },
          { source: "transcript", path: "transcripts/chat-1.md", title: "chat-1", snippet: "We agreed the Friday launch needs review.", score: 2 },
        ],
      });
    }
    if (method === "GET" && path === "/workspace/ws_test/memory/deploy-notes") {
      return Response.json({ topic: deployTopic, body: "- Production deploys happen on Fridays after code review" });
    }
    if (method === "GET" && path === "/workspace/ws_test/memory/health") {
      return Response.json({ topic: healthTopic, body: "- Takes medication daily for a chronic illness" });
    }
    if (method === "POST" && path === "/workspace/ws_test/memory/extract") {
      return Response.json(state.extractOutcome);
    }
    if (method === "POST" && path === "/workspace/ws_test/memory/forget") {
      return Response.json({ ok: true, deleted: true, topic: "deploy-notes" });
    }
    if (method === "POST" && path.startsWith("/workspace/ws_test/memory/")) {
      return Response.json({ ok: true, topic: { ...deployTopic, slug: path.split("/").pop() ?? "memory" }, body: "", created: true, changed: true, consolidated: false, indexOverCap: false, indexOverLines: false, indexOverBytes: false, hint: null });
    }
    if (method === "GET" && path === "/workspace/ws_test/opencode/session/ses_1/message") {
      return Response.json(state.sessionMessages);
    }
    if (method === "GET" && path === "/workspace/ws_test/opencode/session") {
      return Response.json([{ id: "ses_other", title: "Deployment decisions", directory: "/workspace/project", time: { created: 10, updated: 20 } }]);
    }
    if (method === "GET" && path === "/workspace/ws_test/opencode/session/ses_other/message") {
      return Response.json([
        { info: { id: "msg_other_1", role: "user", time: { created: 1 } }, parts: [{ type: "text", text: "We decided to deploy on Friday." }] },
      ]);
    }
    if (path.startsWith("/workspace/ws_test/opencode2/")) {
      return Response.json({ data: [], cursor: { next: null } });
    }
    return Response.json([]);
  };

  return { calls, state, fetchImpl };
}

async function pluginFixture(t: TestContext) {
  const server = createFakeServer();
  const env = { OPENWORK_SERVER_URL: "http://openwork.local", OPENWORK_SERVER_TOKEN: "token" };
  const previousUrl = process.env.OPENWORK_SERVER_URL;
  const previousToken = process.env.OPENWORK_SERVER_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.OPENWORK_SERVER_URL = env.OPENWORK_SERVER_URL;
  process.env.OPENWORK_SERVER_TOKEN = env.OPENWORK_SERVER_TOKEN;
  globalThis.fetch = server.fetchImpl;
  t.after(() => {
    if (previousUrl === undefined) delete process.env.OPENWORK_SERVER_URL;
    else process.env.OPENWORK_SERVER_URL = previousUrl;
    if (previousToken === undefined) delete process.env.OPENWORK_SERVER_TOKEN;
    else process.env.OPENWORK_SERVER_TOKEN = previousToken;
    globalThis.fetch = previousFetch;
  });
  let currentNow = 10_000;
  const hooks = await OpenWorkMemory({ directory: "/workspace/project" }, undefined, {
    fetchImpl: server.fetchImpl,
    env,
    now: () => currentNow,
    enabledTtlMs: 30_000,
  });
  return {
    ...server,
    hooks,
    advance: (ms: number) => {
      currentNow += ms;
    },
  };
}

function callsMatching(calls: RecordedCall[], method: string, path: string) {
  return calls.filter((call) => call.method === method && call.path === path);
}

test("when the flag is off every hook and tool short-circuits on the cached flag check", async (t) => {
  const { calls, state, hooks } = await pluginFixture(t);
  state.enabled = false;
  calls.length = 0;
  const system = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, system);
  await hooks["experimental.chat.messages.transform"]({}, {
    messages: [{ info: { id: "msg_1", sessionID: "ses_1", role: "user" }, parts: [{ type: "text", text: "remember this: I prefer dark mode" }] }],
  });
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_1", callID: "call_1" }, { title: "./deploy", output: "done", metadata: {} });
  await hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } } });
  const read = JSON.parse(String(await hooks.tool.memory_read.execute({ topic: "deploy-notes" }, { directory: "/workspace/project" }))) as { ok: boolean; code?: string };
  const search = JSON.parse(String(await hooks.tool.memory_search.execute({ query: "deploy" }, { directory: "/workspace/project" }))) as { ok: boolean; code?: string };
  assert.deepEqual(system.system, ["base"]);
  assert.equal(read.ok, false);
  assert.equal(read.code, "memory_disabled");
  assert.equal(search.ok, false);
  assert.equal(search.code, "memory_disabled");
  assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), ["GET /managed-policy/memory"]);
});

test("system context injects the capped index, hides sensitive pointers and loads relevant topics once", async (t) => {
  const { calls, state, hooks } = await pluginFixture(t);
  const lines = [
    "- [deploy-notes](topics/deploy-notes.md): Production deploys happen on Fridays",
    "- [health](topics/health.md): Takes medication daily",
  ];
  for (let index = 0; index < 220; index += 1) lines.push(`filler line ${index}`);
  state.indexContent = lines.join("\n");

  const first = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, first);
  const injected = first.system[0] ?? "";
  assert.ok(injected.startsWith("base"));
  assert.ok(injected.includes("## Memory index"));
  assert.ok(injected.includes("- [deploy-notes](topics/deploy-notes.md):"));
  assert.ok(!injected.includes("topics/health.md"));
  assert.ok(injected.includes("filler line 197"));
  assert.ok(!injected.includes("filler line 198"));
  const indexBlock = injected.split("## Memory index\n\n")[1]?.split("\n\n## ")[0] ?? "";
  assert.equal(indexBlock.split("\n").length, 199);

  await hooks["experimental.chat.messages.transform"]({}, {
    messages: [{ info: { id: "msg_1", sessionID: "ses_1", role: "user" }, parts: [{ type: "text", text: "When is the deploy Friday?" }] }],
  });
  const second = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, second);
  const withTopic = second.system[0] ?? "";
  assert.ok(withTopic.includes("Topics relevant to this conversation"));
  assert.ok(withTopic.includes("Production deploys happen on Fridays after code review"));
  assert.equal(callsMatching(calls, "GET", "/workspace/ws_test/memory/deploy-notes").length, 1);

  const third = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, third);
  assert.equal(callsMatching(calls, "GET", "/workspace/ws_test/memory/deploy-notes").length, 1);

  state.includeSensitive = true;
  const sensitive = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, sensitive);
  assert.ok((sensitive.system[0] ?? "").includes("topics/health.md"));
});

test("remember this forces extraction and forget this calls the forget route with a fallback write", async (t) => {
  const { calls, state, hooks } = await pluginFixture(t);
  const messages = (text: string) => ({
    messages: [{ info: { id: "msg_1", sessionID: "ses_1", role: "user" }, parts: [{ type: "text", text }] }],
  });
  await hooks["experimental.chat.messages.transform"]({}, messages("remember this: I prefer dark mode"));
  const extract = callsMatching(calls, "POST", "/workspace/ws_test/memory/extract");
  assert.equal(extract.length, 1);
  assert.equal(extract[0]?.body?.force, true);
  assert.match(String(extract[0]?.body?.exchange ?? ""), /remember this: I prefer dark mode/);
  assert.equal(callsMatching(calls, "POST", "/workspace/ws_test/memory/i-prefer-dark-mode").length, 0);

  calls.length = 0;
  await hooks["experimental.chat.messages.transform"]({}, messages("forget the deployment notes"));
  const forget = callsMatching(calls, "POST", "/workspace/ws_test/memory/forget");
  assert.equal(forget.length, 1);
  assert.equal(forget[0]?.body?.target, "the deployment notes");
  assert.equal(callsMatching(calls, "POST", "/workspace/ws_test/memory/extract").length, 0);

  calls.length = 0;
  await hooks["experimental.chat.messages.transform"]({}, messages("forget this"));
  const forgetThis = callsMatching(calls, "POST", "/workspace/ws_test/memory/forget");
  assert.equal(forgetThis.length, 1);
  assert.equal(forgetThis[0]?.body?.target, undefined);
  assert.match(String(forgetThis[0]?.body?.context ?? ""), /forget this/);

  calls.length = 0;
  state.extractOutcome = { outcome: { remembered: false, skipped: "model_unavailable" } };
  await hooks["experimental.chat.messages.transform"]({}, messages("remember this: I prefer dark mode"));
  const fallback = callsMatching(calls, "POST", "/workspace/ws_test/memory/i-prefer-dark-mode");
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]?.body?.type, "user");
  assert.equal(fallback[0]?.body?.note, "I prefer dark mode");
});

test("session idle extracts the last exchange with tool summaries and model once per assistant reply", async (t) => {
  const { calls, state, hooks } = await pluginFixture(t);
  const system = { system: ["base"] };
  await hooks["experimental.chat.system.transform"]({ sessionID: "ses_1", model: { providerID: "openwork", id: "model_x" } }, system);
  await hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_1", callID: "call_1" }, { title: "./deploy", output: "ok", metadata: {} });
  await hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } } });
  const first = callsMatching(calls, "POST", "/workspace/ws_test/memory/extract");
  assert.equal(first.length, 1);
  const exchange = String(first[0]?.body?.exchange ?? "");
  assert.match(exchange, /User: We decided to move the customer rollout to January\./);
  assert.match(exchange, /Assistant: Noted, the rollout moved to January with the same owners\./);
  assert.match(exchange, /Tools used:/);
  assert.match(exchange, /bash: \.\/deploy/);
  assert.deepEqual(first[0]?.body?.model, { providerId: "openwork", modelId: "model_x" });
  assert.equal(first[0]?.body?.sessionId, "ses_1");

  await hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } } });
  assert.equal(callsMatching(calls, "POST", "/workspace/ws_test/memory/extract").length, 1);

  state.sessionMessages = [
    ...state.sessionMessages,
    {
      info: { id: "msg_assistant_2", sessionID: "ses_1", role: "assistant", time: { created: 3 } },
      parts: [{ type: "text", text: "Updated the plan for January." }],
    },
  ] as unknown[];
  await hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_1", status: { type: "idle" } } } });
  const second = callsMatching(calls, "POST", "/workspace/ws_test/memory/extract");
  assert.equal(second.length, 2);
  assert.match(String(second[1]?.body?.exchange ?? ""), /Updated the plan for January/);
});

test("memory tools read topics and merge topic, transcript-file and session search results", async (t) => {
  const { hooks } = await pluginFixture(t);
  const read = JSON.parse(String(await hooks.tool.memory_read.execute({ topic: "deploy-notes" }, { directory: "/workspace/project" }))) as {
    ok: boolean;
    topic: string;
    title: string;
    type: string;
    path: string;
    sensitive: boolean;
    body: string;
  };
  assert.equal(read.ok, true);
  assert.equal(read.topic, "deploy-notes");
  assert.equal(read.title, "Deployment notes");
  assert.equal(read.type, "project");
  assert.equal(read.path, "topics/deploy-notes.md");
  assert.equal(read.sensitive, false);
  assert.match(read.body, /Fridays after code review/);
  const sensitiveRead = JSON.parse(String(await hooks.tool.memory_read.execute({ topic: "health" }, { directory: "/workspace/project" }))) as { sensitive: boolean };
  assert.equal(sensitiveRead.sensitive, true);

  const search = JSON.parse(String(await hooks.tool.memory_search.execute({ query: "deploy Friday", limit: 5 }, { directory: "/workspace/project" }))) as {
    ok: boolean;
    query: string;
    results: Array<Record<string, unknown>>;
  };
  assert.equal(search.ok, true);
  assert.equal(search.query, "deploy Friday");
  assert.ok(search.results.length >= 3);
  const topicIndex = search.results.findIndex((result) => result.source === "topic");
  const firstTranscriptIndex = search.results.findIndex((result) => result.source === "transcript");
  assert.equal(topicIndex, 0);
  assert.ok(firstTranscriptIndex > topicIndex);
  const topicHit = search.results[topicIndex];
  assert.equal(topicHit?.path, "topics/deploy-notes.md");
  assert.equal(topicHit?.topic, "deploy-notes");
  assert.equal(topicHit?.type, "project");
  assert.ok(typeof topicHit?.snippet === "string" && topicHit.snippet.length > 0);
  const fileHit = search.results.find((result) => result.path === "transcripts/chat-1.md");
  assert.equal(fileHit?.source, "transcript");
  assert.ok(typeof fileHit?.title === "string");
  const sessionHit = search.results.find((result) => result.sessionId === "ses_other");
  assert.equal(sessionHit?.source, "transcript");
  assert.equal(sessionHit?.path, "session/ws_test/ses_other");
  assert.equal(sessionHit?.workspaceId, "ws_test");
  assert.match(String(sessionHit?.snippet ?? ""), /Friday/);

  const limited = JSON.parse(String(await hooks.tool.memory_search.execute({ query: "deploy Friday", limit: 1 }, { directory: "/workspace/project" }))) as { results: Array<Record<string, unknown>> };
  assert.equal(limited.results.length, 1);
  assert.equal(limited.results[0]?.source, "topic");
});
