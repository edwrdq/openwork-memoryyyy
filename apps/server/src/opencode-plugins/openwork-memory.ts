import { z } from "zod";
import { appendAgentInstructions, createInstructionSection } from "./agent-instruction-compose.js";
import { detectMemoryCommand, stripRememberPreamble } from "../memory/commands.js";
import { searchOpenWorkSessions } from "./openwork-extensions-preview.js";

type MemoryModelRef = { providerId: string; modelId: string };

type PluginContext = {
  directory?: string;
  worktree?: string;
  sessionID?: string;
};

type SystemTransformInput = {
  sessionID?: string;
  model?: { id?: string; providerID?: string };
};

type TransformMessage = {
  info?: unknown;
  parts?: unknown;
};

type MessagesTransformInput = {
  sessionID?: string;
  model?: { id?: string; providerID?: string };
};

type MessagesOutput = {
  messages?: unknown;
};

type ToolAfterInput = {
  tool?: string;
  sessionID?: string;
  callID?: string;
  args?: unknown;
};

type ToolAfterOutput = {
  title?: string;
  output?: string;
  metadata?: unknown;
};

type EventInput = {
  event?: {
    type?: string;
    properties?: unknown;
  };
  model?: { id?: string; providerID?: string };
};

export type MemoryPluginDependencies = {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  enabledTtlMs?: number;
  extractEngine?: "v2";
  fetchSessionMessages?: (workspaceId: string, sessionID: string) => Promise<Array<{ id: string; role: string; text: string }> | null | undefined>;
};

const MEMORY_INDEX_MAX_LINES = 200;
const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
const MEMORY_SYSTEM_INSTRUCTION = `Long-term memory about the person and their work lives in files outside this workspace. The index below is capped to its first 200 lines or 25KB and is not a complete chat log. Call memory_search to search memory topics and OpenWork transcripts, and memory_read with a topic slug from the index or a search result before relying on a note. The person can say "remember this" to save something long-term and "forget this" to remove it. Do not treat anything derivable from the codebase or already written in AGENTS.md or CLAUDE.md as memory.`;

const readArgsSchema = z.object({
  topic: z.string().trim().min(1).describe("Topic slug from the memory index or a memory_search result."),
});

const searchArgsSchema = z.object({
  query: z.string().trim().min(1).describe("Words to find in memory topics and OpenWork conversation transcripts."),
  limit: z.number().int().min(1).max(20).optional().describe("Maximum number of unified results to return. Defaults to 10."),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const property = value[key];
  return typeof property === "string" && property.trim().length > 0 ? property.trim() : undefined;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function contextDirectory(value: unknown): string | undefined {
  const nested = isRecord(value) && isRecord(value.context) ? value.context : value;
  return optionalString(nested, "directory") ?? optionalString(nested, "worktree");
}

function truncateText(value: string, maxChars: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function capMemoryIndexText(value: string, maxLines = MEMORY_INDEX_MAX_LINES, maxBytes = MEMORY_INDEX_MAX_BYTES): string {
  const normalized = value.replace(/\r\n/g, "\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  let text = lines.slice(0, maxLines).join("\n");
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length > maxBytes) {
    let end = maxBytes;
    while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
    text = buffer.subarray(0, end).toString("utf8");
  }
  return text;
}

function messageTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text") continue;
    if (part.synthetic === true || part.ignored === true) continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim());
  }
  return texts.join("\n\n");
}

function parseMessage(value: unknown): { id: string; sessionID?: string; role: string; text: string } | null {
  if (!isRecord(value)) return null;
  const info = isRecord(value.info) ? value.info : value;
  const role = typeof info.role === "string" ? info.role : typeof value.role === "string" ? value.role : typeof value.type === "string" ? value.type : "";
  const id = typeof info.id === "string" ? info.id : typeof value.id === "string" ? value.id : "";
  const sessionID = typeof info.sessionID === "string" ? info.sessionID : typeof value.sessionID === "string" ? value.sessionID : undefined;
  const parts = Array.isArray(value.parts) ? value.parts : Array.isArray(value.content) ? value.content : [];
  const text = messageTextFromParts(parts);
  if (!role || !text) return null;
  return { id, role, ...(sessionID ? { sessionID } : {}), text };
}

function parseMessages(output: MessagesOutput): Array<{ id: string; sessionID?: string; role: string; text: string }> {
  const raw = Array.isArray(output.messages) ? output.messages : [];
  const parsed: Array<{ id: string; sessionID?: string; role: string; text: string }> = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const message = parseMessage(entry);
    if (message) parsed.push(message);
  }
  return parsed;
}

function fallbackSlug(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "memory";
}

function sessionSnippet(value: unknown): string {
  if (!isRecord(value)) return "";
  const parts = [typeof value.before === "string" ? value.before : "", typeof value.match === "string" ? value.match : "", typeof value.after === "string" ? value.after : ""];
  return truncateText(parts.join(""), 240);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Memory request failed.";
}

export const OpenWorkMemory = async (factoryInput?: unknown, _options?: unknown, dependencies?: MemoryPluginDependencies) => {
  const fetchImpl = dependencies?.fetchImpl ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
  const env = dependencies?.env ?? process.env;
  const now = dependencies?.now ?? Date.now;
  const enabledTtlMs = dependencies?.enabledTtlMs ?? 30_000;
  const extractEngine = dependencies?.extractEngine;
  const factoryDirectory = contextDirectory(factoryInput);
  let disposed = false;
  let enabledCache: { value: boolean; expiresAt: number; pending?: Promise<boolean> } | null = null;
  const workspaceIdByDirectory = new Map<string, string>();
  const modelBySession = new Map<string, MemoryModelRef>();
  const queryBySession = new Map<string, string>();
  const loadedTopicsBySession = new Map<string, Set<string>>();
  const toolSummariesBySession = new Map<string, string[]>();
  const lastExtractedBySession = new Map<string, string>();

  const serverAddress = (): { url: string; token: string } => {
    const url = typeof env.OPENWORK_SERVER_URL === "string" ? env.OPENWORK_SERVER_URL.trim().replace(/\/+$/, "") : "";
    const token = typeof env.OPENWORK_SERVER_TOKEN === "string" ? env.OPENWORK_SERVER_TOKEN.trim() : "";
    if (!url || !token) throw new Error("Memory is only available when OpenCode is launched by OpenWork.");
    return { url, token };
  };

  const requestJson = async (
    path: string,
    init?: { method?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<unknown> => {
    const { url, token } = serverAddress();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(`${url}${path}`, {
      method: init?.method ?? "GET",
      headers,
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { message: text };
      }
    }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.message === "string" ? payload.message : `OpenWork server request failed (${response.status}).`;
      throw new Error(message);
    }
    return payload;
  };

  const memoryEnabled = async (): Promise<boolean> => {
    if (disposed) return false;
    const current = now();
    if (enabledCache && enabledCache.expiresAt > current) return enabledCache.value;
    if (enabledCache?.pending) return enabledCache.pending;
    const pending = (async () => {
      try {
        const payload = await requestJson("/managed-policy/memory", { signal: AbortSignal.timeout(3_000) });
        return isRecord(payload) && payload.enabled === true;
      } catch {
        return false;
      }
    })();
    const entry: { value: boolean; expiresAt: number; pending?: Promise<boolean> } = { value: false, expiresAt: current + enabledTtlMs, pending };
    enabledCache = entry;
    const value = await pending;
    entry.pending = undefined;
    entry.value = value;
    entry.expiresAt = now() + enabledTtlMs;
    return value;
  };

  const resolveWorkspaceId = async (directoryOverride?: string): Promise<string | null> => {
    const directory = directoryOverride ?? factoryDirectory;
    const key = directory ? normalizePath(directory) : "";
    const cached = workspaceIdByDirectory.get(key);
    if (cached) return cached;
    try {
      const payload = await requestJson("/workspaces");
      const items = isRecord(payload) && Array.isArray(payload.items) ? payload.items.filter(isRecord) : [];
      const candidates = items.filter((item) => typeof item.id === "string" && typeof item.path === "string");
      let selected: Record<string, unknown> | undefined;
      if (key) {
        selected = candidates.find((item) => normalizePath(String(item.path)) === key)
          ?? candidates.find((item) => key.startsWith(`${normalizePath(String(item.path))}/`));
      }
      if (!selected && items.length === 1) selected = items[0];
      const id = selected && typeof selected.id === "string" ? selected.id : null;
      if (id) workspaceIdByDirectory.set(key, id);
      return id;
    } catch {
      return null;
    }
  };

  const memoryPath = (workspaceId: string, suffix = ""): string => `/workspace/${encodeURIComponent(workspaceId)}/memory${suffix}`;

  const fetchSessionMessages = async (workspaceId: string, sessionID: string): Promise<Array<{ id: string; role: string; text: string }>> => {
    if (dependencies?.fetchSessionMessages) {
      try {
        const provided = await dependencies.fetchSessionMessages(workspaceId, sessionID);
        if (provided) return provided;
      } catch {
      }
    }
    const payload = await requestJson(`/workspace/${encodeURIComponent(workspaceId)}/opencode/session/${encodeURIComponent(sessionID)}/message?limit=12`);
    const list = Array.isArray(payload) ? payload : isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    const parsed: Array<{ id: string; role: string; text: string }> = [];
    for (const entry of list) {
      const message = parseMessage(entry);
      if (message) parsed.push({ id: message.id, role: message.role, text: message.text });
    }
    return parsed;
  };

  const fallbackRemember = async (workspaceId: string, text: string): Promise<void> => {
    const note = truncateText(stripRememberPreamble(text) || text, 2_000);
    if (!note) return;
    const slug = fallbackSlug(note);
    await requestJson(memoryPath(workspaceId, `/${encodeURIComponent(slug)}`), {
      method: "POST",
      body: { title: truncateText(note, 80), type: "user", note },
    });
  };

  const handleRemember = async (workspaceId: string, sessionID: string | undefined, text: string, previousAssistant?: string): Promise<void> => {
    const exchangeParts = [previousAssistant ? `Assistant: ${previousAssistant}` : "", `User: ${text}`].filter(Boolean);
    const exchange = exchangeParts.join("\n\n").slice(-12_000);
    const model = sessionID ? modelBySession.get(sessionID) : undefined;
    try {
      const payload = await requestJson(memoryPath(workspaceId, "/extract"), {
        method: "POST",
        body: {
          exchange,
          force: true,
          ...(sessionID ? { sessionId: sessionID } : {}),
          ...(model ? { model } : {}),
          ...(extractEngine ? { engine: extractEngine } : {}),
        },
      });
      const outcome = isRecord(payload) && isRecord(payload.outcome) ? payload.outcome : null;
      if (outcome && outcome.remembered === true) return;
      const skipped = outcome && typeof outcome.skipped === "string" ? outcome.skipped : null;
      if (skipped === "sensitive_hard") return;
    } catch {
    }
    try {
      await fallbackRemember(workspaceId, text);
    } catch {
    }
  };

  const handleForget = async (workspaceId: string, text: string, target: string | null): Promise<void> => {
    try {
      await requestJson(memoryPath(workspaceId, "/forget"), {
        method: "POST",
        body: {
          ...(target ? { target } : { context: text }),
        },
      });
    } catch {
    }
  };

  const runIdleExtraction = async (sessionID: string): Promise<void> => {
    const workspaceId = await resolveWorkspaceId();
    if (!workspaceId) return;
    const model = modelBySession.get(sessionID);
    if (!model) return;
    const messages = await fetchSessionMessages(workspaceId, sessionID);
    const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const summaries = toolSummariesBySession.get(sessionID) ?? [];
    toolSummariesBySession.delete(sessionID);
    if (!lastUser) return;
    if (lastAssistant && lastExtractedBySession.get(sessionID) === lastAssistant.id) return;
    if (lastAssistant) lastExtractedBySession.set(sessionID, lastAssistant.id);
    if (detectMemoryCommand(lastUser.text)) return;
    const exchangeParts = [
      lastAssistant ? `Assistant: ${lastAssistant.text}` : "",
      `User: ${lastUser.text}`,
      summaries.length > 0 ? `Tools used:\n${summaries.map((summary) => `- ${summary}`).join("\n")}` : "",
    ].filter(Boolean);
    const exchange = exchangeParts.join("\n\n").slice(-12_000);
    try {
      await requestJson(memoryPath(workspaceId, "/extract"), {
        method: "POST",
        body: {
          exchange,
          sessionId: sessionID,
          ...(model ? { model } : {}),
          ...(extractEngine ? { engine: extractEngine } : {}),
        },
      });
    } catch {
    }
  };

  const memoryReadTool = {
    description: "Read one long-term memory topic file by slug. Use a slug from the memory index in system context or from memory_search. Returns the topic metadata and markdown body.",
    args: readArgsSchema.shape,
    async execute(rawArgs: unknown, context?: unknown) {
      if (!(await memoryEnabled())) {
        return JSON.stringify({ ok: false, code: "memory_disabled", error: "Memory is not turned on for this organization." });
      }
      const parsed = readArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return JSON.stringify({ ok: false, code: "invalid_args", error: "topic is required." });
      const workspaceId = await resolveWorkspaceId(contextDirectory(context));
      if (!workspaceId) return JSON.stringify({ ok: false, code: "workspace_unavailable", error: "No OpenWork workspace matches this session." });
      try {
        const payload = await requestJson(memoryPath(workspaceId, `/${encodeURIComponent(parsed.data.topic)}`));
        if (!isRecord(payload) || !isRecord(payload.topic)) throw new Error("Memory topic response is invalid.");
        return JSON.stringify({
          ok: true,
          topic: payload.topic.slug,
          title: payload.topic.title,
          type: payload.topic.type,
          summary: payload.topic.summary,
          sensitive: payload.topic.sensitive === true,
          path: payload.topic.path,
          body: typeof payload.body === "string" ? payload.body : "",
        }, null, 2);
      } catch (error) {
        return JSON.stringify({ ok: false, code: "memory_not_found", error: errorMessage(error) });
      }
    },
  };

  const memorySearchTool = {
    description: "Search long-term memory. Searches topics/*.md first (title, summary and body), then transcripts via OpenWork session search. Returns a unified result list tagged source \"topic\" (with path topics/<slug>.md, topic, title, type, snippet) or source \"transcript\" (with path transcripts/<file> or session/<workspaceId>/<sessionId>, sessionId, workspaceId, title, snippet). Topic hits come before transcript hits.",
    args: searchArgsSchema.shape,
    async execute(rawArgs: unknown, context?: unknown) {
      if (!(await memoryEnabled())) {
        return JSON.stringify({ ok: false, code: "memory_disabled", error: "Memory is not turned on for this organization." });
      }
      const parsed = searchArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return JSON.stringify({ ok: false, code: "invalid_args", error: "query is required." });
      const limit = parsed.data.limit ?? 10;
      const workspaceId = await resolveWorkspaceId(contextDirectory(context));
      const topicResults: Array<Record<string, unknown>> = [];
      const transcriptFileResults: Array<Record<string, unknown>> = [];
      if (workspaceId) {
        try {
          const payload = await requestJson(memoryPath(workspaceId, `/search?q=${encodeURIComponent(parsed.data.query)}&limit=${limit}`));
          const results = isRecord(payload) && Array.isArray(payload.results) ? payload.results.filter(isRecord) : [];
          for (const result of results) {
            if (result.source === "topic") {
              topicResults.push({
                source: "topic",
                path: result.path,
                topic: result.topic,
                title: result.title,
                type: result.type,
                snippet: result.snippet,
                score: result.score,
              });
            } else if (result.source === "transcript") {
              transcriptFileResults.push({
                source: "transcript",
                path: result.path,
                title: result.title,
                snippet: result.snippet,
                score: result.score,
              });
            }
          }
        } catch {
        }
      }
      const sessionResults: Array<Record<string, unknown>> = [];
      try {
        const search = await searchOpenWorkSessions({
          query: parsed.data.query,
          limit: Math.max(1, Math.min(limit, 5)),
          scanLimit: 50,
          messageLimit: 120,
        });
        const items = isRecord(search) && search.ok === true && Array.isArray(search.results) ? search.results.filter(isRecord) : [];
        for (const item of items) {
          if (typeof item.sessionId !== "string" || typeof item.workspaceId !== "string") continue;
          sessionResults.push({
            source: "transcript",
            path: `session/${item.workspaceId}/${item.sessionId}`,
            sessionId: item.sessionId,
            workspaceId: item.workspaceId,
            title: typeof item.title === "string" ? item.title : item.sessionId,
            snippet: sessionSnippet(item.snippet),
            kind: item.kind,
          });
        }
      } catch {
      }
      const results = [...topicResults, ...transcriptFileResults, ...sessionResults].slice(0, limit);
      return JSON.stringify({ ok: true, query: parsed.data.query, results }, null, 2);
    },
  };

  return {
    "experimental.chat.system.transform": async (input: SystemTransformInput, output: { system: string[] }) => {
      if (!(await memoryEnabled())) return;
      if (!input || typeof input !== "object") return;
      const sessionID = typeof input.sessionID === "string" ? input.sessionID : "";
      if (input.model && typeof input.model.id === "string" && typeof input.model.providerID === "string") {
        if (sessionID) modelBySession.set(sessionID, { providerId: input.model.providerID, modelId: input.model.id });
      }
      const workspaceId = await resolveWorkspaceId();
      if (!workspaceId) return;
      let memoryPayload: Record<string, unknown>;
      try {
        const raw = await requestJson(memoryPath(workspaceId));
        if (!isRecord(raw)) return;
        memoryPayload = raw;
      } catch {
        return;
      }
      const topics = Array.isArray(memoryPayload.topics) ? memoryPayload.topics.filter(isRecord) : [];
      const settings = isRecord(memoryPayload.settings) ? memoryPayload.settings : {};
      const includeSensitive = settings.includeSensitive === true;
      const sensitiveSlugs = new Set(topics.filter((topic) => topic.sensitive === true && typeof topic.slug === "string").map((topic) => String(topic.slug)));
      const indexRecord = isRecord(memoryPayload.index) ? memoryPayload.index : {};
      const rawIndexContent = typeof indexRecord.content === "string" ? capMemoryIndexText(indexRecord.content) : "";
      const indexContent = includeSensitive || sensitiveSlugs.size === 0
        ? rawIndexContent
        : rawIndexContent.split("\n").filter((line) => {
          const match = /^- \[([^\]]+)\]\(/.exec(line);
          return !match || !sensitiveSlugs.has(match[1] ?? "");
        }).join("\n");
      const loadedSections: string[] = [];
      const query = sessionID ? queryBySession.get(sessionID) : undefined;
      if (query && query.trim() && topics.length > 0) {
        try {
          const searchPayload = await requestJson(memoryPath(workspaceId, `/search?q=${encodeURIComponent(query.slice(0, 240))}&limit=3`));
          const hits = isRecord(searchPayload) && Array.isArray(searchPayload.results) ? searchPayload.results.filter(isRecord) : [];
          const loaded = loadedTopicsBySession.get(sessionID) ?? new Set<string>();
          loadedTopicsBySession.set(sessionID, loaded);
          let loadedCount = 0;
          for (const hit of hits) {
            if (hit.source !== "topic" || typeof hit.topic !== "string") continue;
            if (loaded.has(hit.topic)) continue;
            if (loadedCount >= 2) break;
            try {
              const file = await requestJson(memoryPath(workspaceId, `/${encodeURIComponent(hit.topic)}`));
              if (!isRecord(file) || !isRecord(file.topic)) continue;
              loaded.add(hit.topic);
              loadedCount += 1;
              const title = typeof file.topic.title === "string" ? file.topic.title : hit.topic;
              const body = typeof file.body === "string" ? file.body : "";
              loadedSections.push(`### ${title} (${hit.topic}, ${typeof file.topic.type === "string" ? file.topic.type : "user"})\n${truncateText(body, 6_000)}`);
            } catch {
            }
          }
        } catch {
        }
      }
      if (!indexContent.trim() && loadedSections.length === 0) return;
      const sections = [
        "# Memory",
        MEMORY_SYSTEM_INSTRUCTION,
        "## Memory index",
        indexContent.trim() ? indexContent.trim() : "(empty)",
        ...(loadedSections.length > 0 ? ["## Topics relevant to this conversation", ...loadedSections] : []),
      ];
      appendAgentInstructions(output.system, createInstructionSection("memory", sections.join("\n\n")));
    },
    "experimental.chat.messages.transform": async (input: MessagesTransformInput, output: MessagesOutput) => {
      if (!(await memoryEnabled())) return;
      const messages = parseMessages(output);
      if (messages.length === 0) return;
      let lastUserIndex = -1;
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index]?.role === "user") {
          lastUserIndex = index;
          break;
        }
      }
      if (lastUserIndex < 0) return;
      const lastUser = messages[lastUserIndex];
      if (!lastUser) return;
      const sessionID = lastUser.sessionID ?? (typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : undefined);
      if (sessionID && input?.model && typeof input.model.id === "string" && typeof input.model.providerID === "string") {
        modelBySession.set(sessionID, { providerId: input.model.providerID, modelId: input.model.id });
      }
      if (sessionID) queryBySession.set(sessionID, lastUser.text);
      const command = detectMemoryCommand(lastUser.text);
      if (!command) return;
      const workspaceId = await resolveWorkspaceId();
      if (!workspaceId) return;
      if (command.kind === "forget") {
        await handleForget(workspaceId, lastUser.text, command.target);
        return;
      }
      let previousAssistant: string | undefined;
      for (let index = lastUserIndex - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (candidate?.role === "assistant") {
          previousAssistant = candidate.text;
          break;
        }
      }
      await handleRemember(workspaceId, sessionID, lastUser.text, previousAssistant);
    },
    "tool.execute.after": async (input: ToolAfterInput, output: ToolAfterOutput) => {
      if (!(await memoryEnabled())) return;
      if (!isRecord(input) || !isRecord(output)) return;
      const sessionID = typeof input.sessionID === "string" ? input.sessionID : "";
      const toolName = typeof input.tool === "string" ? input.tool : "";
      if (!sessionID || !toolName) return;
      const title = typeof output.title === "string" ? output.title : "";
      const summary = truncateText(`${toolName}${title ? `: ${title}` : ""}`, 160);
      const list = toolSummariesBySession.get(sessionID) ?? [];
      list.push(summary);
      while (list.length > 5) list.shift();
      toolSummariesBySession.set(sessionID, list);
    },
    event: async (input: EventInput) => {
      if (!(await memoryEnabled())) return;
      if (!isRecord(input) || !isRecord(input.event)) return;
      const event = input.event;
      if (event.type !== "session.status") return;
      const properties = isRecord(event.properties) ? event.properties : {};
      const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : "";
      const status = isRecord(properties.status) ? properties.status : {};
      if (!sessionID || status.type !== "idle") return;
      if (input.model && typeof input.model.id === "string" && typeof input.model.providerID === "string") {
        modelBySession.set(sessionID, { providerId: input.model.providerID, modelId: input.model.id });
      }
      try {
        await runIdleExtraction(sessionID);
      } catch {
      }
    },
    tool: {
      memory_read: memoryReadTool,
      memory_search: memorySearchTool,
    },
    dispose: async () => {
      disposed = true;
      enabledCache = null;
      workspaceIdByDirectory.clear();
      modelBySession.clear();
      queryBySession.clear();
      loadedTopicsBySession.clear();
      toolSummariesBySession.clear();
      lastExtractedBySession.clear();
    },
  };
};
