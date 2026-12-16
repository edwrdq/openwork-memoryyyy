import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseFrontmatter } from "../src/frontmatter.js";
import {
  detectMemoryCommand,
  stripRememberPreamble,
} from "../src/memory/commands.js";
import {
  isTrivialMemoryExchange,
  MemoryExtractionThrottle,
  parseExtractionResponse,
  findTopicForExtraction,
} from "../src/memory/extraction.js";
import {
  buildMemoryProviderRequest,
  parseMemoryProviderResponse,
  resolveMemoryCompletionTarget,
} from "../src/memory/model-completion.js";
import { selectRelevantTopics } from "../src/memory/relevance.js";
import { searchMemoryTopics, searchMemoryTranscriptFiles } from "../src/memory/search.js";
import { classifyMemorySensitivity } from "../src/memory/sensitivity.js";
import {
  deleteMemoryTopic,
  listMemoryTopics,
  MemoryStoreError,
  readMemoryIndexView,
  readMemorySettings,
  readMemoryTopic,
  readMemoryTopicContent,
  writeMemorySettings,
  writeMemoryTopic,
} from "../src/memory/store.js";
import { MEMORY_TYPES, type MemoryTopic, type MemoryType } from "../src/memory/types.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "openwork-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = () => new Date("2026-12-16T10:00:00.000Z");
  return { root, options: { root, now } };
}

test("the index cap truncates what is read, never what is stored, and writes flag overflow", async (t) => {
  const { root, options } = await fixture(t);
  const lines = ["# Memory", ""];
  for (let index = 0; index < 230; index += 1) {
    lines.push(`- [topic-${index}](topics/topic-${index}.md): description ${index}`);
  }
  const raw = `${lines.join("\n")}\n`;
  await mkdir(join(root, "topics"), { recursive: true });
  await writeFile(join(root, "MEMORY.md"), raw);

  const view = await readMemoryIndexView(options);
  assert.equal(view.overCap, true);
  assert.equal(view.overLines, true);
  assert.equal(view.truncated, true);
  assert.equal(view.content.split("\n").length, 200);
  assert.equal(await readFile(join(root, "MEMORY.md"), "utf8"), raw);

  const write = await writeMemoryTopic({ slug: "new-topic", title: "New topic", type: "project", note: "Ship memory next week" }, options);
  assert.equal(write.indexOverCap, true);
  assert.equal(write.indexOverLines, true);
  assert.ok(write.hint && write.hint.includes("200-line"));
  const after = await readFile(join(root, "MEMORY.md"), "utf8");
  assert.ok(after.includes("- [topic-0](topics/topic-0.md):"));
  assert.ok(after.includes("- [new-topic](topics/new-topic.md):"));
  assert.ok(after.split("\n").length > 230);
});

test("the 25KB index cap truncates what is injected without losing lines", async (t) => {
  const { root, options } = await fixture(t);
  const big = `${Array.from({ length: 30 }, (_, index) => `${String(index).padStart(2, "0")} ${"x".repeat(1000)}`).join("\n")}\n`;
  await writeFile(join(root, "MEMORY.md"), big);
  const view = await readMemoryIndexView(options);
  assert.equal(view.overCap, true);
  assert.equal(view.overBytes, true);
  assert.equal(view.overLines, false);
  assert.ok(Buffer.byteLength(view.content, "utf8") <= 25 * 1024);
  assert.ok(view.content.split("\n").length <= 200);
  assert.equal(await readFile(join(root, "MEMORY.md"), "utf8"), big);
});

test("topic files round-trip frontmatter and classify every memory type", async (t) => {
  const { root, options } = await fixture(t);
  for (const type of MEMORY_TYPES) {
    const result = await writeMemoryTopic({ slug: `kind-${type}`, title: `Kind ${type}`, type, note: `Note for ${type}` }, options);
    assert.equal(result.created, true);
    assert.equal(result.topic.type, type);
    const content = await readFile(join(root, "topics", `kind-${type}.md`), "utf8");
    const parsed = parseFrontmatter(content);
    assert.equal(parsed.data.type, type);
    assert.equal(parsed.data.title, `Kind ${type}`);
    assert.equal(parsed.data.createdAt, "2026-12-16T10:00:00.000Z");
    assert.equal(parsed.data.updatedAt, "2026-12-16T10:00:00.000Z");
    assert.match(content, /- Note for/);
  }
  const listed = await listMemoryTopics(options);
  assert.deepEqual(listed.map((topic) => topic.type).sort(), [...MEMORY_TYPES].sort());
  const read = await readMemoryTopic("kind-feedback", options);
  assert.equal(read?.topic.type, "feedback");
  assert.equal(read?.body, "- Note for feedback");
  await assert.rejects(
    () => writeMemoryTopic({ slug: "bad", title: "Bad", type: "other" as unknown as MemoryType, note: "x" }, options),
    (error: unknown) => error instanceof MemoryStoreError && error.code === "invalid_type",
  );
  assert.equal((await listMemoryTopics(options)).length, MEMORY_TYPES.length);
});

test("soft-sensitive topics are stored but marked, and hard-sensitive notes need opt-in", async (t) => {
  const { root, options } = await fixture(t);
  assert.equal(classifyMemorySensitivity("I take daily medication for a chronic illness").level, "soft");
  assert.equal(classifyMemorySensitivity("My political party is Green").level, "soft");
  assert.equal(classifyMemorySensitivity("I go to church on Sundays").level, "soft");
  assert.equal(classifyMemorySensitivity("My SSN is 123-45-6789").level, "hard");
  assert.equal(classifyMemorySensitivity("I have a criminal record from 2019").level, "hard");
  assert.equal(classifyMemorySensitivity("My immigration status is pending").level, "hard");
  assert.equal(classifyMemorySensitivity("The deployment pipeline runs on Fridays").level, "none");

  const soft = await writeMemoryTopic({ slug: "health", title: "Health notes", type: "user", note: "I take daily medication for a chronic illness" }, options);
  assert.equal(soft.topic.sensitive, true);
  assert.match(await readFile(join(root, "topics", "health.md"), "utf8"), /sensitive: true/);
  const topics = await listMemoryTopics(options);
  assert.deepEqual(selectRelevantTopics("daily medication health", topics), []);
  assert.equal(selectRelevantTopics("daily medication health", topics, { includeSensitive: true })[0]?.slug, "health");

  await assert.rejects(
    () => writeMemoryTopic({ slug: "ssn", title: "Identity", type: "user", note: "My SSN is 123-45-6789" }, options),
    (error: unknown) => error instanceof MemoryStoreError && error.code === "sensitive_hard",
  );
  assert.equal(await readMemoryTopicContent("ssn", options), null);

  const allowed = await writeMemoryTopic({ slug: "identity", title: "Identity", type: "user", note: "Passport number is P12345678", allowSensitive: true }, options);
  assert.equal(allowed.topic.sensitive, true);
  assert.equal((await readMemorySettings(options)).includeSensitive, false);
  assert.deepEqual(await writeMemorySettings({ includeSensitive: true }, options), { includeSensitive: true });
  assert.equal((await readMemorySettings(options)).includeSensitive, true);
  const criminal = await writeMemoryTopic({ slug: "legal", title: "Legal", type: "user", note: "I have a criminal record from 2019" }, options);
  assert.equal(criminal.topic.sensitive, true);
  assert.equal((await listMemoryTopics(options)).some((topic) => topic.slug === "health" && topic.sensitive), true);
});

test("similar notes update an existing entry instead of appending another bullet", async (t) => {
  const { options } = await fixture(t);
  const first = await writeMemoryTopic({ slug: "preferences", title: "Work preferences", type: "user", note: "Prefers concise answers without preamble" }, options);
  assert.equal(first.consolidated, false);
  const second = await writeMemoryTopic({ slug: "preferences", title: "Work preferences", type: "user", note: "Prefers concise answers without long preambles" }, options);
  assert.equal(second.consolidated, true);
  const merged = await readMemoryTopicContent("preferences", options);
  assert.equal(merged?.body.split("\n").filter((line) => line.startsWith("- ")).length, 1);
  assert.match(merged?.body ?? "", /long preambles/);
  const third = await writeMemoryTopic({ slug: "preferences", title: "Work preferences", type: "user", note: "Uses dark mode in every editor" }, options);
  assert.equal(third.consolidated, false);
  const final = await readMemoryTopicContent("preferences", options);
  assert.equal(final?.body.split("\n").filter((line) => line.startsWith("- ")).length, 2);
  const decision = {
    remember: true,
    type: "user" as const,
    topic: "work-preferences",
    title: "Work preferences",
    summary: "Prefers concise answers",
    note: "Prefers concise answers",
  };
  const topics: MemoryTopic[] = await listMemoryTopics(options);
  assert.equal(findTopicForExtraction(decision, topics)?.slug, "preferences");
});

test("search returns topic hits and transcript-file hits with snippets and sensitive filtering", async (t) => {
  const { root, options } = await fixture(t);
  await writeMemoryTopic({ slug: "deploy-notes", title: "Deployment notes", type: "project", note: "Production deploys happen on Fridays after code review" }, options);
  await writeMemoryTopic({ slug: "coffee", title: "Coffee order", type: "user", note: "Prefers oat milk flat white" }, options);
  await writeMemoryTopic({ slug: "health", title: "Health", type: "user", note: "Takes medication daily" }, options);
  await mkdir(join(root, "transcripts"), { recursive: true });
  await writeFile(join(root, "transcripts", "chat-1.md"), "We agreed the launch happens on Friday after the review.\n");

  const topicHits = await searchMemoryTopics("deploy fridays", options);
  assert.equal(topicHits[0]?.source, "topic");
  assert.equal(topicHits[0]?.topic, "deploy-notes");
  assert.equal(topicHits[0]?.path, "topics/deploy-notes.md");
  assert.ok(topicHits[0]?.snippet.toLowerCase().includes("fridays"));
  assert.equal((await searchMemoryTopics("medication", options)).length, 0);
  assert.equal((await searchMemoryTopics("medication", { ...options, includeSensitive: true }))[0]?.topic, "health");

  const transcriptHits = await searchMemoryTranscriptFiles("launch Friday", options);
  assert.equal(transcriptHits[0]?.source, "transcript");
  assert.equal(transcriptHits[0]?.path, "transcripts/chat-1.md");
  assert.equal(transcriptHits[0]?.title, "chat-1");
  assert.ok(transcriptHits[0]?.snippet.includes("Friday"));
  assert.deepEqual(await searchMemoryTranscriptFiles("nonexistentword", options), []);
});

test("remember and forget commands detect intent without firing on questions or negations", () => {
  assert.deepEqual(detectMemoryCommand("remember this: I prefer dark mode"), { kind: "remember" });
  assert.deepEqual(detectMemoryCommand("Please remember that I use bun"), { kind: "remember" });
  assert.deepEqual(detectMemoryCommand("remember: standup moves to 9am"), { kind: "remember" });
  assert.deepEqual(detectMemoryCommand("keep this in mind for launch"), { kind: "remember" });
  assert.equal(detectMemoryCommand("Do you remember this?"), null);
  assert.equal(detectMemoryCommand("do not forget the milk"), null);
  assert.equal(detectMemoryCommand("don't forget this"), null);
  assert.deepEqual(detectMemoryCommand("forget this"), { kind: "forget", target: null });
  assert.deepEqual(detectMemoryCommand("forget the deployment notes"), { kind: "forget", target: "the deployment notes" });
  assert.equal(detectMemoryCommand("we should discuss launch timing"), null);
  assert.equal(stripRememberPreamble("remember this: I prefer dark mode"), "I prefer dark mode");
  assert.equal(stripRememberPreamble("keep this in mind - standup moved"), "standup moved");
});

test("extraction parsing, trivial exchange skipping and the 30 second throttle", () => {
  const fenced = parseExtractionResponse('```json\n{"remember":true,"type":"feedback","topic":"Code Style","title":"Code style","summary":"Prefers tabs","note":"Prefers tabs over spaces"}\n```');
  assert.equal(fenced.remember, true);
  assert.equal(fenced.type, "feedback");
  assert.equal(fenced.topic, "code-style");
  assert.equal(fenced.note, "Prefers tabs over spaces");
  assert.equal(parseExtractionResponse('{"remember":true,"type":"project","note":"Launch is on Jan 15","title":"Launch"}').remember, true);
  assert.deepEqual(parseExtractionResponse("not json at all"), { remember: false });
  assert.equal(parseExtractionResponse('{"remember":true,"type":"mystery","note":"x"}').remember, false);
  assert.equal(parseExtractionResponse('{"remember":false}').remember, false);

  assert.equal(isTrivialMemoryExchange("ok thanks"), true);
  assert.equal(isTrivialMemoryExchange("short"), true);
  assert.equal(isTrivialMemoryExchange("User: We reviewed the Q3 launch plan and decided to move the customer rollout to January.\nAssistant: Noted, the rollout moved to January with the same owners."), false);

  const throttle = new MemoryExtractionThrottle();
  const exchange = "User: We reviewed the Q3 launch plan and decided to move the customer rollout to January.\nAssistant: Noted, the rollout moved to January with the same owners.";
  assert.equal(throttle.skipReason({ key: "ws", exchange, now: 1000 }), null);
  throttle.mark("ws", 1000);
  assert.equal(throttle.skipReason({ key: "ws", exchange, now: 2000 }), "rate_limited");
  assert.equal(throttle.skipReason({ key: "ws", exchange, now: 30_999 }), "rate_limited");
  assert.equal(throttle.skipReason({ key: "ws", exchange, now: 31_000 }), null);
  assert.equal(throttle.skipReason({ key: "ws", exchange, now: 2000, force: true }), null);
  assert.equal(throttle.skipReason({ key: "ws", exchange: "ok thanks", now: 2000 }), "trivial");
});

test("model completion targets resolve configured providers and build single-shot requests", () => {
  const providers = {
    openwork: {
      npm: "@ai-sdk/openai-compatible",
      env: ["OPENWORK_TEST_KEY"],
      models: { gwm_one: { name: "One" } },
      options: { baseURL: "https://gateway.example.invalid/v1" },
    },
  };
  const resolved = resolveMemoryCompletionTarget({ providers, envValues: new Map([["OPENWORK_TEST_KEY", "key"]]) });
  assert.equal(resolved?.providerId, "openwork");
  assert.equal(resolved?.modelId, "gwm_one");
  assert.equal(resolveMemoryCompletionTarget({ providers, envValues: new Map() }), null);

  const target = {
    providerId: "openwork",
    modelId: "gwm_one",
    npm: "@ai-sdk/openai-compatible",
    baseUrl: "https://gateway.example.invalid/v1",
    credential: "secret",
    headers: {},
  };
  const request = buildMemoryProviderRequest(target, { system: "sys", prompt: "hi" });
  assert.equal(request.url, "https://gateway.example.invalid/v1/chat/completions");
  assert.equal(request.init.method, "POST");
  assert.equal(new Headers(request.init.headers).get("authorization"), "Bearer secret");
  const body = JSON.parse(String(request.init.body)) as { model: string; messages: Array<{ role: string; content: string }> };
  assert.equal(body.model, "gwm_one");
  assert.deepEqual(body.messages, [{ role: "system", content: "sys" }, { role: "user", content: "hi" }]);

  const root = buildMemoryProviderRequest({ ...target, npm: "@ai-sdk/openai", baseUrl: "https://api.example.invalid" }, { system: "s", prompt: "p" });
  assert.equal(root.url, "https://api.example.invalid/v1/chat/completions");
  const anthropic = buildMemoryProviderRequest({ ...target, npm: "@ai-sdk/anthropic", baseUrl: "https://anthropic.example.invalid" }, { system: "s", prompt: "p" });
  assert.equal(anthropic.url, "https://anthropic.example.invalid/v1/messages");
  assert.equal(new Headers(anthropic.init.headers).get("x-api-key"), "secret");
  assert.equal(parseMemoryProviderResponse({ choices: [{ message: { content: "ok" } }] }), "ok");
  assert.equal(parseMemoryProviderResponse({ content: [{ type: "text", text: "ok" }] }), "ok");
});

test("deleting a topic removes its file and pointer line", async (t) => {
  const { root, options } = await fixture(t);
  await writeMemoryTopic({ slug: "temporary", title: "Temporary", type: "reference", note: "Link lives in the wiki" }, options);
  await writeMemoryTopic({ slug: "keep", title: "Keep", type: "project", note: "Keep this topic around" }, options);
  const result = await deleteMemoryTopic("temporary", options);
  assert.equal(result.deleted, true);
  assert.equal(await readMemoryTopicContent("temporary", options), null);
  const index = await readFile(join(root, "MEMORY.md"), "utf8");
  assert.ok(!index.includes("temporary"));
  assert.ok(index.includes("- [keep](topics/keep.md):"));
  assert.equal((await deleteMemoryTopic("missing", options)).deleted, false);
});
