import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../workspace-kv-store.js";
import {
  listMemoryTopics,
  memoryTokens,
  readMemoryTopicContent,
  readMemorySettings,
  resolveMemoryRoot,
  transcriptsDir,
  truncateMemoryText,
  type MemoryStoreOptions,
} from "./store.js";
import type { MemoryTopicSearchHit, MemoryTranscriptSearchHit } from "./types.js";

const SNIPPET_RADIUS = 60;

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function buildSnippet(text: string, needle: string): string {
  const normalized = normalizeText(text);
  if (!normalized) return "";
  const needleLower = needle.trim().toLowerCase();
  const index = needleLower ? normalized.toLowerCase().indexOf(needleLower) : -1;
  if (index < 0) return truncateMemoryText(normalized, SNIPPET_RADIUS * 2);
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(normalized.length, index + needleLower.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

function firstMatchingNeedle(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  for (const term of terms) {
    if (lower.includes(term)) return term;
  }
  return terms[0] ?? "";
}

export type TopicSearchOptions = MemoryStoreOptions & {
  limit?: number;
  includeSensitive?: boolean;
};

export async function searchMemoryTopics(query: string, options: TopicSearchOptions = {}): Promise<MemoryTopicSearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const root = resolveMemoryRoot(options);
  const settings = await readMemorySettings(options);
  const includeSensitive = options.includeSensitive === true || settings.includeSensitive;
  const phrase = trimmed.toLowerCase();
  const terms = [...new Set(memoryTokens(trimmed))];
  if (terms.length === 0 && !phrase) return [];
  const slugPhrase = phrase.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const limit = Math.max(1, options.limit ?? 10);
  const topics = await listMemoryTopics(options);
  const hits: MemoryTopicSearchHit[] = [];
  for (const topic of topics) {
    if (topic.sensitive && !includeSensitive) continue;
    const file = await readMemoryTopicContent(topic.slug, options);
    if (!file) continue;
    const title = topic.title.toLowerCase();
    const summary = topic.summary.toLowerCase();
    const body = file.body.toLowerCase();
    const slug = topic.slug.toLowerCase();
    let score = 0;
    if (title.includes(phrase)) score += 8;
    if (summary.includes(phrase)) score += 5;
    if (slug === slugPhrase || slug.includes(slugPhrase)) score += 4;
    if (body.includes(phrase)) score += 3;
    for (const term of terms) {
      if (title.includes(term)) score += 3;
      if (summary.includes(term)) score += 2;
      if (slug.includes(term)) score += 2;
      if (body.includes(term)) score += 1;
    }
    if (score === 0) continue;
    const snippetSource = file.body || topic.summary || topic.title;
    const snippet = buildSnippet(snippetSource, firstMatchingNeedle(snippetSource, terms.length > 0 ? terms : [phrase]));
    hits.push({ source: "topic", path: topic.path, topic: topic.slug, title: topic.title, type: topic.type, snippet, score });
  }
  hits.sort((left, right) => right.score - left.score || left.title.localeCompare(right.title));
  return hits.slice(0, limit);
}

export async function searchMemoryTranscriptFiles(query: string, options: TopicSearchOptions = {}): Promise<MemoryTranscriptSearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const root = resolveMemoryRoot(options);
  const entries = await readdir(transcriptsDir(root), { withFileTypes: true }).catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  });
  const phrase = trimmed.toLowerCase();
  const terms = [...new Set(memoryTokens(trimmed))];
  const limit = Math.max(1, options.limit ?? 10);
  const hits: MemoryTranscriptSearchHit[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:md|txt)$/i.test(entry.name)) continue;
    const path = join(transcriptsDir(root), entry.name);
    const content = await readFile(path, "utf8").catch(() => "");
    if (!content) continue;
    const lower = content.toLowerCase();
    let score = 0;
    if (lower.includes(phrase)) score += 5;
    for (const term of terms) {
      if (lower.includes(term)) score += 1;
    }
    if (score === 0) continue;
    const title = entry.name.replace(/\.(?:md|txt)$/i, "");
    const snippet = buildSnippet(content, firstMatchingNeedle(content, terms.length > 0 ? terms : [phrase]));
    hits.push({ source: "transcript", path: `transcripts/${entry.name}`, title, snippet, score });
  }
  hits.sort((left, right) => right.score - left.score || left.title.localeCompare(right.title));
  return hits.slice(0, limit);
}
