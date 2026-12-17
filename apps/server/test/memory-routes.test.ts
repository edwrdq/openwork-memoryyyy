import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalService } from "../src/approvals.js";
import { ApiError } from "../src/errors.js";
import { ReloadEventStore } from "../src/events.js";
import { readMemoryTopic, readMemorySettings } from "../src/memory/store.js";
import { matchRoute, type Route } from "../src/routes/registry.js";
import { registerMemoryRoutes } from "../src/routes/memory.js";
import type { RequestContext } from "../src/routes/registry.js";
import { TokenService } from "../src/tokens.js";
import { UiControlMailbox } from "../src/ui-control.js";
import type { ServerConfig, WorkspaceInfo } from "../src/types.js";

const MEANINGFUL_EXCHANGE =
  "User: We reviewed the Q3 launch plan and decided to move the customer rollout to January.\nAssistant: Noted, the rollout moved to January with the same owners and updated the plan.";

async function fixture(t: TestContext, extra: Partial<Parameters<typeof registerMemoryRoutes>[0]> = {}) {
  const root = await mkdtemp(join(tmpdir(), "openwork-memory-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "project");
  await mkdir(workspaceRoot, { recursive: true });
  const workspace: WorkspaceInfo = {
    id: "ws_test",
    name: "Test workspace",
    path: workspaceRoot,
    preset: "starter",
    workspaceType: "local",
  };
  const config = {
    token: "token",
    hostToken: "host-token",
    approval: { mode: "manual", timeoutMs: 1_000 },
    workspaces: [workspace],
    authorizedRoots: [workspaceRoot],
    readOnly: false,
    configPath: join(root, "server.json"),
  } as ServerConfig;
  const memoryRoot = join(root, "memory");
  const routes: Route[] = [];
  const scopes: string[] = [];
  const nowRef = { value: 1_000 };
  let completions: string[] = [];
  const completionCalls: Array<{ prompt: string; system: string }> = [];
  registerMemoryRoutes({
    routes,
    config,
    jsonResponse: (data: unknown, status = 200) => Response.json(data, { status }),
    readJsonBody: async (request: Request) => {
      const text = await request.text();
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    },
    ensureWritable: () => undefined,
    requireClientScope: (_ctx: RequestContext, scope) => {
      scopes.push(scope);
    },
    resolveWorkspaceWithoutBootstrap: async (_config, id) => {
      if (id === workspace.id) return workspace;
      throw new ApiError(404, "workspace_not_found", "Workspace not found");
    },
    memoryRoot,
    now: () => nowRef.value,
    completeMemory: async (input) => {
      completionCalls.push({ prompt: input.prompt, system: input.system });
      return completions.shift() ?? JSON.stringify({ remember: false });
    },
    ...extra,
  });

  async function invoke(method: string, path: string, body?: unknown) {
    const url = new URL(path, "http://openwork.test");
    const route = matchRoute(routes, method, url.pathname);
    assert.ok(route, `No route matched ${method} ${path}`);
    assert.equal(route.auth, "client");
    const request = new Request(url, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    return route.handler({
      request,
      url,
      params: route.params,
      config,
      approvals: new ApprovalService(config.approval),
      reloadEvents: new ReloadEventStore(),
      uiControl: new UiControlMailbox(),
      tokens: new TokenService(config),
      actor: { type: "remote", scope: "collaborator" },
    });
  }

  return {
    root,
    memoryRoot,
    config,
    scopes,
    nowRef,
    completionCalls,
    setCompletions: (next: string[]) => {
      completions = [...next];
    },
    invoke,
  };
}

test("extract writes a topic, debounces for 30 seconds and skips trivial exchanges", async (t) => {
  const { memoryRoot, nowRef, completionCalls, setCompletions, invoke } = await fixture(t);
  setCompletions([
    JSON.stringify({
      remember: true,
      type: "project",
      topic: "launch-plan",
      title: "Launch plan",
      summary: "Customer rollout moved to January",
      note: "Customer rollout moved to January with the same owners",
    }),
  ]);
  const first = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: MEANINGFUL_EXCHANGE });
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { outcome: { remembered: boolean; topic?: string; type?: string; skipped: string | null } };
  assert.equal(firstBody.outcome.remembered, true);
  assert.equal(firstBody.outcome.skipped, null);
  assert.equal(firstBody.outcome.topic, "launch-plan");
  assert.equal(firstBody.outcome.type, "project");
  assert.equal(completionCalls.length, 1);
  assert.match(completionCalls[0]?.system ?? "", /worth remembering long-term/i);
  const saved = await readMemoryTopic("launch-plan", { root: memoryRoot });
  assert.equal(saved?.topic.type, "project");
  assert.match(saved?.body ?? "", /rollout moved to January/);

  const second = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: `${MEANINGFUL_EXCHANGE} More detail.` });
  const secondBody = (await second.json()) as { outcome: { remembered: boolean; skipped: string | null } };
  assert.deepEqual(secondBody.outcome, { remembered: false, skipped: "rate_limited" });
  assert.equal(completionCalls.length, 1);

  nowRef.value = 31_000;
  const third = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: `${MEANINGFUL_EXCHANGE} More detail later.` });
  const thirdBody = (await third.json()) as { outcome: { remembered: boolean; skipped: string | null } };
  assert.deepEqual(thirdBody.outcome, { remembered: false, skipped: "not_remembered" });
  assert.equal(completionCalls.length, 2);

  const trivial = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: "ok thanks" });
  const trivialBody = (await trivial.json()) as { outcome: { skipped: string | null } };
  assert.equal(trivialBody.outcome.skipped, "trivial");
  assert.equal(completionCalls.length, 2);

  setCompletions([
    JSON.stringify({ remember: true, type: "feedback", topic: "tone", title: "Tone", summary: "Prefers concise updates", note: "Prefers concise status updates" }),
  ]);
  const forced = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: MEANINGFUL_EXCHANGE, force: true });
  const forcedBody = (await forced.json()) as { outcome: { remembered: boolean; topic?: string } };
  assert.equal(forcedBody.outcome.remembered, true);
  assert.equal(forcedBody.outcome.topic, "tone");
  assert.equal(completionCalls.length, 3);
  assert.match(completionCalls[2]?.prompt ?? "", /explicitly asked to remember/i);
});

test("soft-sensitive memories are stored marked, hard-sensitive ones need an explicit opt-in", async (t) => {
  const { memoryRoot, nowRef, setCompletions, invoke } = await fixture(t);
  setCompletions([
    JSON.stringify({ remember: true, type: "user", topic: "health", title: "Health", summary: "Takes daily medication", note: "Takes medication daily for a chronic illness" }),
  ]);
  const soft = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: MEANINGFUL_EXCHANGE, force: true });
  const softBody = (await soft.json()) as { outcome: { remembered: boolean; sensitive?: boolean; topic?: string } };
  assert.equal(softBody.outcome.remembered, true);
  assert.equal(softBody.outcome.sensitive, true);
  assert.equal((await readMemoryTopic("health", { root: memoryRoot }))?.topic.sensitive, true);

  const hardJson = JSON.stringify({ remember: true, type: "user", topic: "identity", title: "Identity", summary: "SSN", note: "My SSN is 123-45-6789" });
  setCompletions([hardJson]);
  nowRef.value = 60_000;
  const blocked = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: MEANINGFUL_EXCHANGE });
  const blockedBody = (await blocked.json()) as { outcome: { remembered: boolean; skipped: string | null } };
  assert.equal(blockedBody.outcome.remembered, false);
  assert.equal(blockedBody.outcome.skipped, "sensitive_hard");
  assert.equal(await readMemoryTopic("identity", { root: memoryRoot }), null);

  const settings = await invoke("PUT", "/workspace/ws_test/memory/settings", { includeSensitive: true });
  assert.equal(settings.status, 200);
  assert.equal((await readMemorySettings({ root: memoryRoot })).includeSensitive, true);
  setCompletions([hardJson]);
  const allowed = await invoke("POST", "/workspace/ws_test/memory/extract", { exchange: MEANINGFUL_EXCHANGE, force: true });
  const allowedBody = (await allowed.json()) as { outcome: { remembered: boolean; sensitive?: boolean } };
  assert.equal(allowedBody.outcome.remembered, true);
  assert.equal(allowedBody.outcome.sensitive, true);
});

test("topic CRUD, read/write activity and forget targets work through the routes", async (t) => {
  const { memoryRoot, invoke } = await fixture(t);
  const writeDeploy = await invoke("POST", "/workspace/ws_test/memory/deploy-notes", {
    title: "Deployment notes",
    type: "project",
    summary: "Deploys happen on Fridays",
    body: "- Production deploys happen on Fridays after code review",
  });
  assert.equal(writeDeploy.status, 200);
  const writeCoffee = await invoke("POST", "/workspace/ws_test/memory/coffee", {
    title: "Coffee order",
    type: "user",
    body: "- Prefers an oat milk flat white",
  });
  assert.equal(writeCoffee.status, 200);

  const listed = await invoke("GET", "/workspace/ws_test/memory");
  const listBody = (await listed.json()) as { topics: Array<{ slug: string; type: string }>; settings: { includeSensitive: boolean }; index: { lineCount: number } };
  assert.equal(listBody.topics.length, 2);
  assert.equal(listBody.settings.includeSensitive, false);
  assert.ok(listBody.index.lineCount > 0);

  const detail = await invoke("GET", "/workspace/ws_test/memory/deploy-notes");
  const detailBody = (await detail.json()) as { topic: { title: string; type: string }; body: string };
  assert.equal(detailBody.topic.title, "Deployment notes");
  assert.equal(detailBody.topic.type, "project");
  assert.match(detailBody.body, /Fridays after code review/);

  const eventsAfterWrites = await invoke("GET", "/workspace/ws_test/memory/events");
  const eventsBody = (await eventsAfterWrites.json()) as { items: Array<{ kind: string; topic: string | null }>; cursor: number; lastWriteSeq: number };
  assert.ok(eventsBody.lastWriteSeq > 0);
  assert.ok(eventsBody.items.some((event) => event.kind === "written" && event.topic === "deploy-notes"));
  assert.ok(eventsBody.items.some((event) => event.kind === "written" && event.topic === "coffee"));

  const status = await invoke("GET", "/workspace/ws_test/memory/status");
  const statusBody = (await status.json()) as { topicCount: number; lastReadAt: string | null; lastWriteAt: string | null; lastAction: string | null; lastTopic: string | null };
  assert.equal(statusBody.topicCount, 2);
  assert.ok(statusBody.lastReadAt);
  assert.ok(statusBody.lastWriteAt);
  assert.equal(statusBody.lastAction, "read");
  assert.equal(statusBody.lastTopic, "deploy-notes");

  await assert.rejects(
    () => invoke("POST", "/workspace/ws_test/memory/ssn", { title: "Identity", type: "user", note: "My SSN is 123-45-6789" }),
    (error: unknown) => error instanceof ApiError && error.status === 422 && error.code === "sensitive_hard",
  );
  assert.equal(await readMemoryTopic("ssn", { root: memoryRoot }), null);

  const missing = await invoke("POST", "/workspace/ws_test/memory/forget", { target: "nonexistent topic" });
  const missingBody = (await missing.json()) as { deleted: boolean };
  assert.equal(missingBody.deleted, false);

  const forgetDeploy = await invoke("POST", "/workspace/ws_test/memory/forget", { target: "deployment notes" });
  const forgetBody = (await forgetDeploy.json()) as { deleted: boolean; topic?: string };
  assert.equal(forgetBody.deleted, true);
  assert.equal(forgetBody.topic, "deploy-notes");
  assert.equal(await readMemoryTopic("deploy-notes", { root: memoryRoot }), null);

  const forgetContext = await invoke("POST", "/workspace/ws_test/memory/forget", { context: "coffee order" });
  const forgetContextBody = (await forgetContext.json()) as { deleted: boolean; topic?: string };
  assert.equal(forgetContextBody.deleted, true);
  assert.equal(forgetContextBody.topic, "coffee");
  assert.equal((await invoke("GET", "/workspace/ws_test/memory")).status, 200);
});

test("search route returns topic hits before transcript file hits with source tags", async (t) => {
  const { memoryRoot, invoke } = await fixture(t);
  await invoke("POST", "/workspace/ws_test/memory/deploy-notes", {
    title: "Deployment notes",
    type: "project",
    note: "Production deploys happen on Fridays",
  });
  await mkdir(join(memoryRoot, "transcripts"), { recursive: true });
  await writeFile(join(memoryRoot, "transcripts", "chat-1.md"), "We agreed the Friday launch needs review.\n");
  const response = await invoke("GET", "/workspace/ws_test/memory/search?q=friday&limit=10");
  const body = (await response.json()) as { ok: boolean; query: string; results: Array<{ source: string; path: string; topic?: string; title?: string; snippet: string }> };
  assert.equal(body.ok, true);
  assert.equal(body.query, "friday");
  const sources = body.results.map((result) => result.source);
  assert.ok(sources.includes("topic"));
  assert.ok(sources.includes("transcript"));
  const topicHit = body.results.find((result) => result.source === "topic");
  assert.equal(topicHit?.path, "topics/deploy-notes.md");
  assert.equal(topicHit?.topic, "deploy-notes");
  const transcriptHit = body.results.find((result) => result.source === "transcript");
  assert.equal(transcriptHit?.path, "transcripts/chat-1.md");
  assert.ok(body.results.every((result) => typeof result.snippet === "string"));
});

test("v2 extraction runs through the engine generate path and failures are model_unavailable without fallback", async (t) => {
  const engineCalls: Array<{ workspaceId: string; sessionId: string; system: string; prompt: string }> = [];
  let fail = false;
  const { invoke, completionCalls, nowRef } = await fixture(t, {
    engineCompleteMemory: async (input) => {
      engineCalls.push(input);
      if (fail) throw new Error("The chat's model could not run memory extraction.");
      return JSON.stringify({ remember: false });
    },
  });
  const first = await invoke("POST", "/workspace/ws_test/memory/extract", {
    exchange: MEANINGFUL_EXCHANGE,
    sessionId: "ses_1",
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
    engine: "v2",
  });
  const firstBody = (await first.json()) as { outcome: { remembered: boolean; skipped: string | null } };
  assert.deepEqual(firstBody.outcome, { remembered: false, skipped: "not_remembered" });
  assert.equal(engineCalls.length, 1);
  assert.equal(engineCalls[0]?.workspaceId, "ws_test");
  assert.equal(engineCalls[0]?.sessionId, "ses_1");
  assert.match(engineCalls[0]?.system ?? "", /worth remembering long-term/i);
  assert.match(engineCalls[0]?.prompt ?? "", /Conversation exchange:/);
  assert.equal(completionCalls.length, 0, "v2 must not use the direct runtime-config completion path");

  nowRef.value = 60_000;
  fail = true;
  const failed = await invoke("POST", "/workspace/ws_test/memory/extract", {
    exchange: MEANINGFUL_EXCHANGE,
    sessionId: "ses_1",
    model: { providerId: "openrouter", modelId: "openai/gpt-4o" },
    engine: "v2",
  });
  const failedBody = (await failed.json()) as { outcome: { remembered: boolean; skipped: string | null } };
  assert.equal(failedBody.outcome.remembered, false);
  assert.equal(failedBody.outcome.skipped, "model_unavailable");
  assert.equal(completionCalls.length, 0, "engine failure must not fall back to another provider");
});
