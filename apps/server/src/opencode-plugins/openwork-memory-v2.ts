import { z } from "zod";
import { OpenWorkMemory } from "./openwork-memory.js";
import { openworkReadTransport, type OpenworkReadTransport } from "./openwork-read-transport.js";
import { addProviderSafeTool } from "./provider-safe-tool-schema.js";

type Registration = { dispose(): Promise<void> };
type JsonRecord = Record<string, unknown>;
type ToolCall = { signal?: AbortSignal; sessionID?: string; messageID?: string; id?: string; agent?: string };
type Tool = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options: { codemode: boolean };
  execute(input: unknown, call: ToolCall): Promise<{ content: Array<{ type: "text"; text: string }> }>;
};
type ContextEvent = {
  sessionID?: string;
  model?: { id?: string; providerID?: string };
  system?: unknown;
  messages?: unknown;
};
type SessionInfo = { model?: { id?: string; providerID?: string } };

export type MemoryV2Context = {
  options?: { url?: unknown; token?: unknown };
  location?: { directory?: string };
  session?: {
    get?(input: { sessionID: string }): Promise<SessionInfo | undefined>;
    context?(input: { sessionID: string }): Promise<unknown[]>;
    hook?(name: "context", callback: (event: ContextEvent) => Promise<void> | void): Promise<Registration>;
  };
  tool?: {
    transform?(callback: (editor: { add(tool: Tool): void }) => void): Promise<Registration>;
    hook?(name: "execute.after", callback: (event: JsonRecord) => Promise<void> | void): Promise<Registration>;
  };
  event?: { subscribe(options: { types: readonly string[]; signal: AbortSignal }): AsyncIterable<unknown> };
};

const TURN_END_EVENTS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(value: unknown): string {
  if (!isRecord(value)) return "";
  const content = Array.isArray(value.content) ? value.content : Array.isArray(value.parts) ? value.parts : [];
  const texts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text") continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim());
  }
  if (texts.length === 0 && typeof value.text === "string" && value.text.trim()) texts.push(value.text.trim());
  if (texts.length === 0 && typeof value.content === "string" && value.content.trim()) texts.push(value.content.trim());
  return texts.join("\n\n");
}

function lastUserSignature(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  let count = 0;
  let last = "";
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const info = isRecord(message.info) ? message.info : message;
    const role = typeof info.role === "string" ? info.role : typeof message.type === "string" ? message.type : "";
    if (role !== "user") continue;
    count += 1;
    last = messageText(message);
  }
  return count > 0 ? `${count}:${last}` : null;
}

function nativeMessages(value: unknown[]): Array<{ id: string; role: string; text: string }> {
  const result: Array<{ id: string; role: string; text: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (entry.type === "user" || entry.type === "assistant") {
      const text = messageText(entry);
      if (!text) continue;
      result.push({ id: typeof entry.id === "string" ? entry.id : "", role: entry.type, text });
      continue;
    }
    const info = isRecord(entry.info) ? entry.info : entry;
    const role = typeof info.role === "string" ? info.role : "";
    const text = messageText(entry);
    if ((role === "user" || role === "assistant") && text) {
      result.push({ id: typeof info.id === "string" ? info.id : "", role, text });
    }
  }
  return result;
}

function bridgeError(payload: unknown, status: number): string {
  if (isRecord(payload)) {
    if (typeof payload.error === "string" && payload.error.trim()) return payload.error.trim();
    if (typeof payload.message === "string" && payload.message.trim()) return payload.message.trim();
  }
  return `Memory bridge request failed (${status}).`;
}

export type MemoryV2Handle = {
  handleContext(event: unknown): Promise<void>;
  dispose(): Promise<void>;
};

export async function createMemoryV2(context: MemoryV2Context): Promise<MemoryV2Handle> {
  const url = typeof context.options?.url === "string" ? context.options.url.trim() : "";
  const token = typeof context.options?.token === "string" ? context.options.token.trim() : "";
  if (!url || !token) return { async handleContext() {}, async dispose() {} };
  const bridge = async (method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> => {
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "openwork_memory", input: { method, path, ...(body !== undefined ? { body } : {}) } }),
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = { message: text }; }
    }
    if (!response.ok) throw new Error(bridgeError(payload, response.status));
    return payload;
  };
  const bridgeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(raw, "http://memory-bridge");
    const method = (init?.method ?? "GET").toUpperCase() === "POST" ? "POST" : "GET";
    let body: unknown;
    if (typeof init?.body === "string" && init.body) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    try {
      const payload = await bridge(method, `${parsed.pathname}${parsed.search}`, body, init?.signal ?? undefined);
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    } catch (error) {
      return Response.json({ message: error instanceof Error ? error.message : "Memory bridge request failed." }, { status: 502 });
    }
  };
  const transport: OpenworkReadTransport = {
    engine: "v2",
    get: path => bridge("GET", path),
    post: (path, body, signal) => bridge("POST", path, body, signal),
  };
  const hooks = await OpenWorkMemory(
    { directory: context.location?.directory },
    undefined,
    {
      fetchImpl: bridgeFetch,
      env: { OPENWORK_SERVER_URL: "http://memory-bridge", OPENWORK_SERVER_TOKEN: "memory-bridge" },
      extractEngine: "v2",
      fetchSessionMessages: async (_workspaceId, sessionID) => {
        if (!context.session?.context) return undefined;
        try {
          const raw = await context.session.context({ sessionID });
          if (!Array.isArray(raw)) return undefined;
          const messages = nativeMessages(raw);
          return messages.length > 0 ? messages : undefined;
        } catch {
          return undefined;
        }
      },
    },
  );
  const registrations: Registration[] = [];
  const lastUserBySession = new Map<string, string>();
  const handleContext = async (rawEvent: unknown) => {
    if (!isRecord(rawEvent)) return;
    const event = rawEvent;
    const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
    const eventModel = isRecord(event.model) ? event.model : undefined;
    let model = eventModel && typeof eventModel.providerID === "string" && typeof eventModel.id === "string"
      ? { providerID: eventModel.providerID, id: eventModel.id } : undefined;
    if (!model && sessionID && typeof context.session?.get === "function") {
      const info = await context.session.get({ sessionID }).catch(() => undefined);
      if (info?.model && typeof info.model.providerID === "string" && typeof info.model.id === "string") {
        model = { providerID: info.model.providerID, id: info.model.id };
      }
    }
    const signature = lastUserSignature(event.messages);
    const shouldTransform = Boolean(sessionID && signature && lastUserBySession.get(sessionID) !== signature);
    if (shouldTransform) lastUserBySession.set(sessionID, signature!);
    if (shouldTransform && Array.isArray(event.messages)) {
      const messages = event.messages.map((message) => isRecord(message) && !("sessionID" in message) ? { ...message, sessionID } : message);
      await hooks["experimental.chat.messages.transform"]({ sessionID, ...(model ? { model } : {}) }, { messages });
    }
    const system = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]({ sessionID, ...(model ? { model } : {}) }, system);
    const injected = system.system.join("\n\n").trim();
    if (injected && Array.isArray(event.system)) event.system.push({ type: "text", text: injected });
  };
  if (typeof context.tool?.transform === "function") {
    registrations.push(await context.tool.transform((editor) => {
      for (const name of ["memory_read", "memory_search"] as const) {
        const base = hooks.tool[name];
        addProviderSafeTool(editor, {
          name,
          description: base.description,
          input: z.toJSONSchema(z.object(base.args)),
          options: { codemode: false },
          async execute(input, call) {
            const text = await openworkReadTransport.run(transport, () => Promise.resolve(base.execute(input, {
              directory: context.location?.directory,
              sessionID: call.sessionID,
            })));
            return { content: [{ type: "text", text: String(text) }] };
          },
        });
      }
    }));
  }
  if (typeof context.tool?.hook === "function") {
    const after = await context.tool.hook("execute.after", async (event) => {
      if (!isRecord(event)) return;
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : "";
      const tool = typeof event.tool === "string" ? event.tool : typeof event.name === "string" ? event.name : "";
      if (!sessionID || !tool) return;
      const result = isRecord(event.result) ? event.result : {};
      const title = typeof result.title === "string" ? result.title : "";
      await hooks["tool.execute.after"](
        { tool, sessionID, ...(typeof event.id === "string" ? { callID: event.id } : {}) },
        { title, output: "", metadata: {} },
      );
    });
    registrations.push(after);
  }
  const controller = new AbortController();
  if (context.event) {
    void (async () => {
      try {
        for await (const event of context.event!.subscribe({ types: [...TURN_END_EVENTS], signal: controller.signal })) {
          if (!isRecord(event) || !TURN_END_EVENTS.some((type) => type === event.type)) continue;
          const data = isRecord(event.data) ? event.data : isRecord(event.properties) ? event.properties : event;
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : typeof data.sessionId === "string" ? data.sessionId : "";
          if (!sessionID) continue;
          let model: { id: string; providerID: string } | undefined;
          if (typeof context.session?.get === "function") {
            const info = await context.session.get({ sessionID }).catch(() => undefined);
            if (info?.model && typeof info.model.providerID === "string" && typeof info.model.id === "string") {
              model = { providerID: info.model.providerID, id: info.model.id };
            }
          }
          await hooks.event({
            event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
            ...(model ? { model } : {}),
          }).catch(() => undefined);
        }
      } catch {
      }
    })();
  }
  return {
    handleContext,
    async dispose() {
      controller.abort();
      for (const registration of registrations) await registration.dispose().catch(() => undefined);
      await hooks.dispose();
    },
  };
}

export async function registerMemoryV2(context: MemoryV2Context): Promise<() => Promise<void>> {
  const memory = await createMemoryV2(context);
  const registration = typeof context.session?.hook === "function"
    ? await context.session.hook("context", (event) => memory.handleContext(event))
    : undefined;
  return async () => {
    await registration?.dispose().catch(() => undefined);
    await memory.dispose();
  };
}

export default {
  id: "openwork.memory",
  setup: (context: MemoryV2Context) => registerMemoryV2(context),
};
