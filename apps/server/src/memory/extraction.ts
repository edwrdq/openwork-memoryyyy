import { z } from "zod";
import { isMemoryType } from "./frontmatter.js";
import { memoryTextSimilarity, memoryTokens, sanitizeMemorySlug, truncateMemoryText } from "./store.js";
import type { ExtractionDecision, MemoryTopic, MemoryType } from "./types.js";

export const MEMORY_EXTRACTION_DEBOUNCE_MS = 30_000;
export const MEMORY_EXTRACTION_INPUT_LIMIT = 12_000;
export const MEMORY_EXTRACTION_TIMEOUT_MS = 20_000;
export const MEMORY_EXTRACTION_MAX_NOTE_CHARS = 2_000;

export const MEMORY_EXTRACTION_SYSTEM_PROMPT = `You decide whether a conversation exchange contains something worth remembering long-term about the person or their work.

Ask yourself: "Is there anything here worth remembering long-term? If yes, which type, and what's the concise note?"

Types:
- user: role, expertise, preferences
- feedback: corrections or confirmed approaches
- project: current work, deadlines, decisions not already in code or git
- reference: where external information lives

Skip anything derivable from the codebase or already written in AGENTS.md or CLAUDE.md.
Never store identification numbers, criminal records, or immigration status unless the person explicitly asked you to remember them. Health, race, religion, and politics are kept only when clearly relevant and are marked sensitive.
Reply with JSON only, no prose:
{"remember":false}
or
{"remember":true,"type":"user|feedback|project|reference","topic":"short-kebab-slug","title":"Short title","summary":"One sentence","note":"Concise note to keep"}
If the person explicitly asked to remember something, set remember true.`;

const extractionResponseSchema = z.object({
  remember: z.boolean().optional(),
  type: z.string().optional(),
  topic: z.string().optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  note: z.string().optional(),
});

export type MemoryCompletionInput = {
  system: string;
  prompt: string;
  model?: { providerId: string; modelId: string };
  signal?: AbortSignal;
};

export type MemoryCompletion = (input: MemoryCompletionInput) => Promise<string>;

const TRIVIAL_MESSAGES = /^(?:ok|okay|thanks|thank you|yes|no|sure|got it|cool|done|hi|hello|hey)[\s.!]*$/i;

export function isTrivialMemoryExchange(exchange: string): boolean {
  const normalized = exchange.replace(/\s+/g, " ").trim();
  if (normalized.length < 60) return true;
  if (TRIVIAL_MESSAGES.test(normalized)) return true;
  return memoryTokens(normalized).length < 8;
}

export class MemoryExtractionThrottle {
  private readonly lastAt = new Map<string, number>();
  private readonly debounceMs: number;

  constructor(debounceMs = MEMORY_EXTRACTION_DEBOUNCE_MS) {
    this.debounceMs = debounceMs;
  }

  skipReason(input: { key: string; exchange: string; force?: boolean; now?: number }): "rate_limited" | "trivial" | null {
    if (input.force === true) return null;
    if (isTrivialMemoryExchange(input.exchange)) return "trivial";
    const now = input.now ?? Date.now();
    const last = this.lastAt.get(input.key);
    if (last !== undefined && now - last < this.debounceMs) return "rate_limited";
    return null;
  }

  mark(key: string, now = Date.now()): void {
    this.lastAt.set(key, now);
  }

  reset(): void {
    this.lastAt.clear();
  }
}

function extractJsonCandidate(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced && fenced[1]) return fenced[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

export function parseExtractionResponse(raw: string): ExtractionDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonCandidate(raw));
  } catch {
    return { remember: false };
  }
  const result = extractionResponseSchema.safeParse(parsed);
  if (!result.success) return { remember: false };
  const data = result.data;
  if (data.remember === false) return { remember: false };
  const note = data.note?.trim();
  const type: MemoryType | undefined = isMemoryType(data.type) ? data.type : undefined;
  if (!note || !type) return { remember: false };
  const title = truncateMemoryText(data.title?.trim() || data.topic?.trim() || note, 80);
  const summary = truncateMemoryText(data.summary?.trim() || note, 150);
  const topicSource = data.topic?.trim() || title;
  return {
    remember: true,
    type,
    topic: sanitizeMemorySlug(topicSource),
    title,
    summary,
    note: truncateMemoryText(note, MEMORY_EXTRACTION_MAX_NOTE_CHARS),
  };
}

function describeExistingTopics(topics: readonly MemoryTopic[]): string {
  if (topics.length === 0) return "(none yet)";
  return topics
    .slice(0, 40)
    .map((topic) => `- ${topic.slug}: ${topic.title} (${topic.type}) - ${topic.summary}`)
    .join("\n");
}

export function buildMemoryExtractionPrompt(input: { exchange: string; existingTopics?: readonly MemoryTopic[]; explicit?: boolean }): string {
  const exchange = input.exchange.trim().slice(0, MEMORY_EXTRACTION_INPUT_LIMIT);
  const guidance = input.explicit === true
    ? "The person explicitly asked to remember something from this exchange. Extract the useful long-term note with remember true."
    : "Decide whether anything in this exchange is worth remembering long-term.";
  return [
    guidance,
    "",
    `Existing topics (reuse an existing topic slug when the note belongs there):`,
    describeExistingTopics(input.existingTopics ?? []),
    "",
    "Conversation exchange:",
    "<exchange>",
    exchange,
    "</exchange>",
  ].join("\n");
}

export function findTopicForExtraction(decision: ExtractionDecision, topics: readonly MemoryTopic[]): MemoryTopic | null {
  if (!decision.remember) return null;
  if (decision.topic) {
    const exact = topics.find((topic) => topic.slug === decision.topic);
    if (exact) return exact;
  }
  const title = decision.title ?? "";
  const summary = decision.summary ?? decision.note ?? "";
  let best: { topic: MemoryTopic; score: number } | null = null;
  for (const topic of topics) {
    const score = Math.max(
      memoryTextSimilarity(topic.title, title),
      memoryTextSimilarity(`${topic.title} ${topic.summary}`, summary),
      memoryTextSimilarity(`${topic.title} ${topic.summary}`, decision.note ?? ""),
      memoryTextSimilarity(`${topic.type} ${topic.title}`, `${decision.type ?? ""} ${title}`),
    );
    if (score >= 0.5 && (!best || score > best.score)) best = { topic, score };
  }
  return best?.topic ?? null;
}

export async function extractMemoryFromExchange(input: {
  exchange: string;
  complete: MemoryCompletion;
  existingTopics?: readonly MemoryTopic[];
  explicit?: boolean;
  model?: { providerId: string; modelId: string };
  signal?: AbortSignal;
}): Promise<ExtractionDecision> {
  const prompt = buildMemoryExtractionPrompt({
    exchange: input.exchange,
    existingTopics: input.existingTopics,
    explicit: input.explicit,
  });
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(MEMORY_EXTRACTION_TIMEOUT_MS)])
    : AbortSignal.timeout(MEMORY_EXTRACTION_TIMEOUT_MS);
  const raw = await input.complete({
    system: MEMORY_EXTRACTION_SYSTEM_PROMPT,
    prompt,
    model: input.model,
    signal,
  });
  return parseExtractionResponse(raw);
}
