import { z } from "zod";
import { ApiError } from "../errors.js";
import { MemoryEventStore } from "../memory/events.js";
import {
  extractMemoryFromExchange,
  findTopicForExtraction,
  MemoryExtractionThrottle,
  type MemoryCompletion,
} from "../memory/extraction.js";
import { classifyMemorySensitivity } from "../memory/sensitivity.js";
import {
  deleteMemoryTopic,
  listMemoryTopics,
  memoryStatus,
  memoryTextSimilarity,
  MemoryStoreError,
  readMemoryActivity,
  readMemoryIndexView,
  readMemorySettings,
  readMemoryTopic,
  resolveMemoryRoot,
  sanitizeMemorySlug,
  writeMemorySettings,
  writeMemoryTopic,
} from "../memory/store.js";
import { searchMemoryTopics, searchMemoryTranscriptFiles } from "../memory/search.js";
import { createRuntimeMemoryCompletion } from "../memory/model-completion.js";
import { MEMORY_TYPES, type ExtractionDecision, type MemoryActivity, type MemoryExtractionOutcome, type MemoryTopic } from "../memory/types.js";
import type { EnvService } from "../env-file.js";
import type { ServerConfig, TokenScope, WorkspaceInfo } from "../types.js";
import { addRoute, type RequestContext, type Route } from "./registry.js";

type JsonResponse = (data: unknown, status?: number) => Response;
type ReadJsonBody = (request: Request) => Promise<Record<string, unknown>>;

interface RegisterMemoryRoutesOptions {
  routes: Route[];
  config: ServerConfig;
  jsonResponse: JsonResponse;
  readJsonBody: ReadJsonBody;
  ensureWritable: (config: ServerConfig) => void;
  requireClientScope: (ctx: RequestContext, required: TokenScope) => void;
  resolveWorkspaceWithoutBootstrap: (config: ServerConfig, id: string) => Promise<WorkspaceInfo>;
  env?: EnvService;
  memoryRoot?: string;
  completeMemory?: MemoryCompletion;
  engineCompleteMemory?: (input: {
    workspaceId: string;
    sessionId: string;
    system: string;
    prompt: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  now?: () => number;
}

const writeTopicSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  body: z.string().max(100_000).optional(),
  note: z.string().trim().min(1).max(5_000).optional(),
  summary: z.string().trim().max(500).optional(),
  sensitive: z.boolean().optional(),
  allowSensitive: z.boolean().optional(),
});

const settingsSchema = z.object({
  includeSensitive: z.boolean(),
});

const extractSchema = z.object({
  exchange: z.string().trim().min(1).max(50_000),
  sessionId: z.string().trim().min(1).max(256).optional(),
  model: z.object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(200),
  }).optional(),
  force: z.boolean().optional(),
  allowSensitive: z.boolean().optional(),
  engine: z.literal("v2").optional(),
});

const forgetSchema = z.object({
  target: z.string().trim().max(200).optional(),
  context: z.string().trim().max(10_000).optional(),
});

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function invalidPayload(error: z.ZodError): ApiError {
  const first = error.issues[0];
  const message = first ? `${first.path.join(".") || "payload"}: ${first.message}` : "The request payload is invalid.";
  return new ApiError(400, "invalid_payload", message);
}

function findTopicForForget(
  target: string | null,
  topics: readonly MemoryTopic[],
  activity?: MemoryActivity,
  context?: string,
): MemoryTopic | null {
  if (target) {
    const normalized = target.trim().toLowerCase();
    if (normalized) {
      const slug = sanitizeMemorySlug(target);
      const exact = topics.find((topic) => topic.slug === slug || topic.slug === normalized)
        ?? topics.find((topic) => topic.title.toLowerCase() === normalized || topic.title.toLowerCase().includes(normalized) || normalized.includes(topic.title.toLowerCase()))
        ?? topics.find((topic) => topic.summary.toLowerCase().includes(normalized));
      if (exact) return exact;
      let best: { topic: MemoryTopic; score: number } | null = null;
      for (const topic of topics) {
        const score = memoryTextSimilarity(`${topic.title} ${topic.summary}`, target);
        if (score >= 0.65 && (!best || score > best.score)) best = { topic, score };
      }
      if (best) return best.topic;
    }
    return null;
  }
  if (context) {
    let best: { topic: MemoryTopic; score: number } | null = null;
    for (const topic of topics) {
      const score = memoryTextSimilarity(`${topic.title} ${topic.summary}`, context);
      if (score >= 0.35 && (!best || score > best.score)) best = { topic, score };
    }
    if (best) return best.topic;
  }
  if (activity?.lastTopic) {
    const last = topics.find((topic) => topic.slug === activity.lastTopic);
    if (last) return last;
  }
  if (topics.length === 1) return topics[0] ?? null;
  return null;
}

export function registerMemoryRoutes(options: RegisterMemoryRoutesOptions): void {
  const {
    routes,
    config,
    jsonResponse,
    readJsonBody,
    ensureWritable,
    requireClientScope,
    resolveWorkspaceWithoutBootstrap,
  } = options;
  const storeOptions = { root: options.memoryRoot };
  const eventStore = new MemoryEventStore();
  const throttle = new MemoryExtractionThrottle();
  const now = () => options.now?.() ?? Date.now();

  addRoute(routes, "GET", "/workspace/:id/memory", "client", async (ctx) => {
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const [topics, index, settings] = await Promise.all([
      listMemoryTopics(storeOptions),
      readMemoryIndexView(storeOptions),
      readMemorySettings(storeOptions),
    ]);
    return noStore(jsonResponse({ topics, settings, index }));
  });

  addRoute(routes, "GET", "/workspace/:id/memory/status", "client", async (ctx) => {
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    return noStore(jsonResponse(await memoryStatus(storeOptions)));
  });

  addRoute(routes, "GET", "/workspace/:id/memory/events", "client", async (ctx) => {
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const sinceRaw = Number(ctx.url.searchParams.get("since"));
    return noStore(jsonResponse(eventStore.list(sinceRaw)));
  });

  addRoute(routes, "PUT", "/workspace/:id/memory/settings", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const parsed = settingsSchema.safeParse(await readJsonBody(ctx.request));
    if (!parsed.success) throw invalidPayload(parsed.error);
    const settings = await writeMemorySettings(parsed.data, storeOptions);
    eventStore.record("settings", null, new Date(now()).toISOString());
    return noStore(jsonResponse({ settings }));
  });

  addRoute(routes, "GET", "/workspace/:id/memory/search", "client", async (ctx) => {
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const query = (ctx.url.searchParams.get("q") ?? "").trim();
    if (!query) return jsonResponse({ ok: true, query: "", results: [] });
    const rawLimit = Number(ctx.url.searchParams.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 10;
    const settings = await readMemorySettings(storeOptions);
    const [topics, transcripts] = await Promise.all([
      searchMemoryTopics(query, { ...storeOptions, limit, includeSensitive: settings.includeSensitive }),
      searchMemoryTranscriptFiles(query, { ...storeOptions, limit }),
    ]);
    const results = [...topics, ...transcripts].sort((left, right) => right.score - left.score || left.title.localeCompare(right.title)).slice(0, limit);
    return noStore(jsonResponse({ ok: true, query, results }));
  });

  addRoute(routes, "POST", "/workspace/:id/memory/extract", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    const workspace = await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const parsed = extractSchema.safeParse(await readJsonBody(ctx.request));
    if (!parsed.success) throw invalidPayload(parsed.error);
    const body = parsed.data;
    const timestamp = now();
    const skip = throttle.skipReason({
      key: workspace.id,
      exchange: body.exchange,
      force: body.force === true,
      now: timestamp,
    });
    if (skip) {
      const outcome: MemoryExtractionOutcome = { remembered: false, skipped: skip };
      return noStore(jsonResponse({ outcome }));
    }
    throttle.mark(workspace.id, timestamp);
    const settings = await readMemorySettings(storeOptions);
    let decision: ExtractionDecision;
    try {
      const topics = await listMemoryTopics(storeOptions);
      const complete: MemoryCompletion = body.engine === "v2"
        ? async (input) => {
            if (!body.sessionId) throw new Error("No model provider is available for memory extraction.");
            if (!options.engineCompleteMemory) throw new Error("No model provider is available for memory extraction.");
            return options.engineCompleteMemory({
              workspaceId: workspace.id,
              sessionId: body.sessionId,
              system: input.system,
              prompt: input.prompt,
              ...(input.signal ? { signal: input.signal } : {}),
            });
          }
        : options.completeMemory ?? createRuntimeMemoryCompletion({
            config,
            workspaceId: workspace.id,
            env: options.env,
          });
      decision = await extractMemoryFromExchange({
        exchange: body.exchange,
        complete,
        existingTopics: topics,
        explicit: body.force === true,
        model: body.model,
        signal: ctx.request.signal,
      });
      if (!decision.remember || !decision.type || !decision.note) {
        const outcome: MemoryExtractionOutcome = { remembered: false, skipped: "not_remembered" };
        return noStore(jsonResponse({ outcome }));
      }
      const existing = findTopicForExtraction(decision, topics);
      const slug = existing?.slug ?? sanitizeMemorySlug(decision.topic || decision.title || decision.note);
      const allowSensitive = body.allowSensitive === true || body.force === true || settings.includeSensitive;
      const sensitivity = classifyMemorySensitivity([decision.title, decision.summary, decision.note].filter(Boolean).join("\n"));
      if (sensitivity.level === "hard" && !allowSensitive) {
        const outcome: MemoryExtractionOutcome = { remembered: false, skipped: "sensitive_hard", sensitive: true };
        return noStore(jsonResponse({ outcome }));
      }
      const write = await writeMemoryTopic({
        slug,
        title: decision.title,
        type: decision.type,
        note: decision.note,
        summary: decision.summary,
        sensitive: sensitivity.level !== "none",
        allowSensitive,
      }, { ...storeOptions, now: () => new Date(timestamp) });
      eventStore.record("written", write.topic.slug, new Date(timestamp).toISOString());
      const outcome: MemoryExtractionOutcome = {
        remembered: true,
        skipped: null,
        topic: write.topic.slug,
        title: write.topic.title,
        type: write.topic.type,
        note: decision.note,
        sensitive: write.topic.sensitive,
        indexOverCap: write.indexOverCap,
      };
      return noStore(jsonResponse({ outcome, hint: write.hint }));
    } catch (error) {
      if (error instanceof MemoryStoreError && error.code === "sensitive_hard") {
        const outcome: MemoryExtractionOutcome = { remembered: false, skipped: "sensitive_hard", message: error.message };
        return noStore(jsonResponse({ outcome }));
      }
      const message = error instanceof Error ? error.message : "Memory extraction failed.";
      const outcome: MemoryExtractionOutcome = {
        remembered: false,
        skipped: body.engine === "v2" || /no model provider/i.test(message) ? "model_unavailable" : "error",
        message,
      };
      return noStore(jsonResponse({ outcome }));
    }
  });

  addRoute(routes, "POST", "/workspace/:id/memory/forget", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const parsed = forgetSchema.safeParse(await readJsonBody(ctx.request));
    if (!parsed.success) throw invalidPayload(parsed.error);
    const topics = await listMemoryTopics(storeOptions);
    const topic = findTopicForForget(parsed.data.target ?? null, topics, readMemoryActivity(resolveMemoryRoot(storeOptions)), parsed.data.context);
    if (!topic) {
      return noStore(jsonResponse({ ok: true, deleted: false, reason: "not_found", candidates: topics.map((item) => item.slug) }));
    }
    const result = await deleteMemoryTopic(topic.slug, storeOptions);
    if (result.deleted) eventStore.record("deleted", topic.slug, new Date(now()).toISOString());
    return noStore(jsonResponse({ ok: true, ...result, topic: topic.slug, title: topic.title }));
  });

  addRoute(routes, "GET", "/workspace/:id/memory/:topic", "client", async (ctx) => {
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const file = await readMemoryTopic(ctx.params.topic ?? "", storeOptions);
    if (!file) throw new ApiError(404, "memory_topic_not_found", "That memory topic does not exist.");
    eventStore.record("read", file.topic.slug, new Date(now()).toISOString());
    return noStore(jsonResponse(file));
  });

  addRoute(routes, "POST", "/workspace/:id/memory/:topic", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const parsed = writeTopicSchema.safeParse(await readJsonBody(ctx.request));
    if (!parsed.success) throw invalidPayload(parsed.error);
    try {
      const result = await writeMemoryTopic({
        ...parsed.data,
        slug: ctx.params.topic,
      }, storeOptions);
      eventStore.record("written", result.topic.slug, new Date(now()).toISOString());
      return noStore(jsonResponse({ ok: true, ...result }));
    } catch (error) {
      if (error instanceof MemoryStoreError) {
        throw new ApiError(error.code === "sensitive_hard" ? 422 : 400, error.code, error.message);
      }
      throw error;
    }
  });

  addRoute(routes, "DELETE", "/workspace/:id/memory/:topic", "client", async (ctx) => {
    ensureWritable(config);
    requireClientScope(ctx, "collaborator");
    await resolveWorkspaceWithoutBootstrap(config, ctx.params.id);
    const result = await deleteMemoryTopic(ctx.params.topic ?? "", storeOptions);
    if (result.deleted) eventStore.record("deleted", ctx.params.topic ?? null, new Date(now()).toISOString());
    return noStore(jsonResponse({ ok: true, ...result }));
  });
}
