import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openworkMemoryDir } from "@openwork/paths";
import { isRecord } from "../workspace-kv-store.js";
import { readMemoryFrontmatter, writeMemoryFrontmatter, isMemoryType } from "./frontmatter.js";
import { classifyMemorySensitivity } from "./sensitivity.js";
import type {
  MemoryActivity,
  MemoryIndexView,
  MemorySettings,
  MemoryStatus,
  MemoryTopic,
  MemoryTopicFile,
  MemoryType,
  MemoryWriteResult,
} from "./types.js";

export const MEMORY_INDEX_FILENAME = "MEMORY.md";
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
export const MEMORY_INDEX_POINTER_MAX_CHARS = 150;
export const MEMORY_INDEX_OVER_CAP_HINT =
  "MEMORY.md is over its 200-line or 25KB cap. The injected index is truncated to the cap; consolidate or remove pointers so nothing is silently lost.";

export type MemoryStoreOptions = {
  root?: string;
  now?: () => Date;
};

export class MemoryStoreError extends Error {
  readonly code: "invalid_slug" | "invalid_type" | "sensitive_hard";
  constructor(code: "invalid_slug" | "invalid_type" | "sensitive_hard", message: string) {
    super(message);
    this.code = code;
  }
}

const activityByRoot = new Map<string, MemoryActivity>();
const lockByRoot = new Map<string, Promise<unknown>>();

export function resolveMemoryRoot(options?: MemoryStoreOptions): string {
  return options?.root ?? openworkMemoryDir();
}

export function topicsDir(root: string): string {
  return join(root, "topics");
}

export function transcriptsDir(root: string): string {
  return join(root, "transcripts");
}

export function topicPath(root: string, slug: string): string {
  return join(topicsDir(root), `${slug}.md`);
}

export function memoryIndexPath(root: string): string {
  return join(root, MEMORY_INDEX_FILENAME);
}

export function memorySettingsPath(root: string): string {
  return join(root, "settings.json");
}

export function isSafeMemorySlug(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 64;
}

export function sanitizeMemorySlug(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug || "memory";
}

function nowIso(options?: MemoryStoreOptions): string {
  return (options?.now?.() ?? new Date()).toISOString();
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateMemoryText(value: string, maxChars: number): string {
  const text = singleLine(value);
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function formatIndexPointer(slug: string, description: string): string {
  const prefix = `- [${slug}](topics/${slug}.md): `;
  const available = Math.max(12, MEMORY_INDEX_POINTER_MAX_CHARS - prefix.length);
  return `${prefix}${truncateMemoryText(description, available)}`;
}

function readUtf8WithinBytes(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

export function measureMemoryIndex(content: string): { lineCount: number; byteLength: number; overLines: boolean; overBytes: boolean; overCap: boolean } {
  const normalized = content.replace(/\r\n/g, "\n");
  const lineCount = normalized.length === 0 ? 0 : normalized.split("\n").length;
  const byteLength = Buffer.byteLength(normalized, "utf8");
  const overLines = lineCount > MEMORY_INDEX_MAX_LINES;
  const overBytes = byteLength > MEMORY_INDEX_MAX_BYTES;
  return { lineCount, byteLength, overLines, overBytes, overCap: overLines || overBytes };
}

export function truncateMemoryIndex(content: string): MemoryIndexView {
  const normalized = content.replace(/\r\n/g, "\n");
  const measured = measureMemoryIndex(normalized);
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  const lineLimited = lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n");
  const overLines = measured.overLines;
  const overBytesOnRaw = measured.overBytes;
  const lineLimitedBytes = Buffer.byteLength(lineLimited, "utf8");
  if (lineLimitedBytes <= MEMORY_INDEX_MAX_BYTES) {
    return {
      content: lineLimited,
      lineCount: measured.lineCount,
      byteLength: measured.byteLength,
      maxLines: MEMORY_INDEX_MAX_LINES,
      maxBytes: MEMORY_INDEX_MAX_BYTES,
      truncated: overLines || overBytesOnRaw,
      overCap: measured.overCap,
      overLines,
      overBytes: overBytesOnRaw,
    };
  }
  const clipped = readUtf8WithinBytes(lineLimited, MEMORY_INDEX_MAX_BYTES);
  return {
    content: clipped,
    lineCount: measured.lineCount,
    byteLength: measured.byteLength,
    maxLines: MEMORY_INDEX_MAX_LINES,
    maxBytes: MEMORY_INDEX_MAX_BYTES,
    truncated: true,
    overCap: true,
    overLines,
    overBytes: overBytesOnRaw,
  };
}

async function withMemoryLock<T>(root: string, task: () => Promise<T>): Promise<T> {
  const key = resolveMemoryRoot({ root });
  const previous = lockByRoot.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.then(() => undefined, () => undefined);
  lockByRoot.set(key, tracked);
  void tracked.finally(() => {
    if (lockByRoot.get(key) === tracked) lockByRoot.delete(key);
  });
  return next;
}

async function ensureMemoryWriteDirs(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(topicsDir(root), { recursive: true, mode: 0o700 });
  await mkdir(transcriptsDir(root), { recursive: true, mode: 0o700 });
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { encoding: "utf8", mode: 0o600 });
  await rename(temp, path);
}

function activityFor(root: string): MemoryActivity {
  const existing = activityByRoot.get(root);
  if (existing) return existing;
  const created: MemoryActivity = { lastReadAt: null, lastWriteAt: null, lastAction: null, lastTopic: null };
  activityByRoot.set(root, created);
  return created;
}

function recordActivity(root: string, action: string, topic: string | null, at: string): void {
  const activity = activityFor(root);
  if (action === "read") activity.lastReadAt = at;
  else activity.lastWriteAt = at;
  activity.lastAction = action;
  activity.lastTopic = topic;
}

export function readMemoryActivity(root: string): MemoryActivity {
  return { ...activityFor(root) };
}

function titleFromSlug(slug: string): string {
  const words = slug.split("-").filter(Boolean);
  if (words.length === 0) return "Memory";
  const first = words[0] ?? "";
  return [first.charAt(0).toUpperCase() + first.slice(1), ...words.slice(1)].join(" ");
}

function deriveSummaryFromBody(body: string, fallback: string): string {
  const firstLine = body
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .find((line) => line.length > 0);
  return truncateMemoryText(firstLine || fallback, 150);
}

function parseTopicContent(slug: string, content: string): { topic: MemoryTopic; body: string } {
  const fallbackTitle = titleFromSlug(slug);
  const { frontmatter, body } = readMemoryFrontmatter(content, fallbackTitle);
  const summary = truncateMemoryText(frontmatter.summary || deriveSummaryFromBody(body, frontmatter.title), 150);
  return {
    topic: {
      slug,
      title: frontmatter.title,
      type: frontmatter.type,
      summary,
      sensitive: frontmatter.sensitive === true,
      createdAt: frontmatter.createdAt ?? "",
      updatedAt: frontmatter.updatedAt ?? "",
      path: `topics/${slug}.md`,
    },
    body,
  };
}

async function readTopicInternal(slug: string, root: string): Promise<MemoryTopicFile | null> {
  try {
    const content = await readFile(topicPath(root, slug), "utf8");
    const parsed = parseTopicContent(slug, content);
    return { topic: parsed.topic, body: parsed.body };
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function listMemoryTopics(options?: MemoryStoreOptions): Promise<MemoryTopic[]> {
  const root = resolveMemoryRoot(options);
  const entries = await readdir(topicsDir(root), { withFileTypes: true }).catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  });
  const topics: MemoryTopic[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const slug = entry.name.slice(0, -3);
    if (!isSafeMemorySlug(slug)) continue;
    const file = await readTopicInternal(slug, root);
    if (!file) continue;
    let updatedAt = file.topic.updatedAt;
    if (!updatedAt) {
      const info = await stat(topicPath(root, slug)).catch(() => null);
      updatedAt = info ? info.mtime.toISOString() : "";
    }
    topics.push({ ...file.topic, updatedAt });
  }
  return topics.sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return right.updatedAt.localeCompare(left.updatedAt);
    return left.slug.localeCompare(right.slug);
  });
}

export async function readMemoryTopicContent(slug: string, options?: MemoryStoreOptions): Promise<MemoryTopicFile | null> {
  if (!isSafeMemorySlug(slug)) return null;
  return readTopicInternal(slug, resolveMemoryRoot(options));
}

export async function readMemoryTopic(slug: string, options?: MemoryStoreOptions): Promise<MemoryTopicFile | null> {
  if (!isSafeMemorySlug(slug)) return null;
  const root = resolveMemoryRoot(options);
  const file = await readTopicInternal(slug, root);
  if (file) recordActivity(root, "read", slug, nowIso(options));
  return file;
}

export async function readMemoryIndexRaw(options?: MemoryStoreOptions): Promise<string> {
  const root = resolveMemoryRoot(options);
  return readFile(memoryIndexPath(root), "utf8").catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return "";
    throw error;
  });
}

export async function readMemoryIndexView(options?: MemoryStoreOptions): Promise<MemoryIndexView> {
  const raw = await readMemoryIndexRaw(options);
  return truncateMemoryIndex(raw);
}

export async function memoryIndexOverCap(options?: MemoryStoreOptions): Promise<boolean> {
  const raw = await readMemoryIndexRaw(options);
  return measureMemoryIndex(raw).overCap;
}

function replacePointerLine(lines: string[], slug: string, pointer: string): string[] {
  const matcher = new RegExp(`^- \\[${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\([^)]*\\):`);
  const index = lines.findIndex((line) => matcher.test(line));
  if (index >= 0) {
    const next = [...lines];
    next[index] = pointer;
    return next;
  }
  const next = [...lines];
  if (next.length === 0) next.push("# Memory", "");
  while (next.length > 0 && next[next.length - 1]?.trim() === "") next.pop();
  next.push(pointer);
  return next;
}

function removePointerLine(lines: string[], slug: string): string[] {
  const matcher = new RegExp(`^- \\[${slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\([^)]*\\):`);
  return lines.filter((line) => !matcher.test(line));
}

async function writeMemoryIndex(root: string, lines: string[]): Promise<{ lineCount: number; byteLength: number; overLines: boolean; overBytes: boolean; overCap: boolean }> {
  await ensureMemoryWriteDirs(root);
  const content = `${lines.join("\n").replace(/\n+$/, "")}\n`;
  await writeFileAtomic(memoryIndexPath(root), content);
  return measureMemoryIndex(content.trimEnd());
}

export async function readMemorySettings(options?: MemoryStoreOptions): Promise<MemorySettings> {
  const root = resolveMemoryRoot(options);
  try {
    const raw = await readFile(memorySettingsPath(root), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return { includeSensitive: isRecord(parsed) && parsed.includeSensitive === true };
  } catch {
    return { includeSensitive: false };
  }
}

export async function writeMemorySettings(input: Partial<MemorySettings>, options?: MemoryStoreOptions): Promise<MemorySettings> {
  const root = resolveMemoryRoot(options);
  const current = await readMemorySettings(options);
  const next: MemorySettings = {
    includeSensitive: typeof input.includeSensitive === "boolean" ? input.includeSensitive : current.includeSensitive,
  };
  await ensureMemoryWriteDirs(root);
  await writeFileAtomic(memorySettingsPath(root), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had", "was", "were", "are", "but", "not", "you",
  "your", "they", "them", "their", "about", "into", "over", "under", "just", "then", "than", "too", "can", "could", "would",
  "should", "will", "shall", "might", "must", "when", "where", "what", "which", "who", "how", "why", "all", "any", "some",
  "there", "here", "been", "being", "also", "very", "more", "most", "much", "many", "such", "each", "other", "only", "own",
  "same", "both", "few", "did", "does", "doing", "doing", "done", "been",
]);

export function memoryTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

function tokenSet(value: string): Set<string> {
  return new Set(memoryTokens(value));
}

export function memoryTextSimilarity(left: string, right: string): number {
  const leftNormalized = singleLine(left).toLowerCase();
  const rightNormalized = singleLine(right).toLowerCase();
  if (!leftNormalized || !rightNormalized) return 0;
  const shorter = leftNormalized.length <= rightNormalized.length ? leftNormalized : rightNormalized;
  const longer = leftNormalized.length <= rightNormalized.length ? rightNormalized : leftNormalized;
  if (shorter.length >= 12 && longer.includes(shorter)) return 1;
  const leftTokens = tokenSet(leftNormalized);
  const rightTokens = tokenSet(rightNormalized);
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0;
  let shared = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) shared += 1;
  }
  return shared / Math.min(leftTokens.size, rightTokens.size);
}

type BulletEntry = { lineIndex: number; text: string };

function bulletEntries(lines: string[]): BulletEntry[] {
  const entries: BulletEntry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    if (match && match[1]) entries.push({ lineIndex: index, text: match[1] });
  }
  return entries;
}

export function consolidateMemoryEntry(body: string, note: string): { body: string; consolidated: boolean; matched: string | null } {
  const nextNote = singleLine(note);
  if (!nextNote) return { body, consolidated: false, matched: null };
  const lines = body.length > 0 ? body.split("\n") : [];
  const entries = bulletEntries(lines);
  let best: { entry: BulletEntry; score: number } | null = null;
  for (const entry of entries) {
    const score = memoryTextSimilarity(entry.text, nextNote);
    if (!best || score > best.score) best = { entry, score };
  }
  if (best && best.score >= 0.6) {
    const next = [...lines];
    next[best.entry.lineIndex] = `- ${nextNote}`;
    return { body: next.join("\n"), consolidated: true, matched: best.entry.text };
  }
  const trimmed = body.trimEnd();
  if (!trimmed) return { body: `- ${nextNote}`, consolidated: false, matched: null };
  const separated = entries.length > 0 ? `${trimmed}\n- ${nextNote}` : `${trimmed}\n\n- ${nextNote}`;
  return { body: separated, consolidated: false, matched: null };
}

export type WriteMemoryTopicInput = {
  slug?: string;
  title?: string;
  type?: MemoryType;
  body?: string;
  note?: string;
  summary?: string;
  sensitive?: boolean;
  allowSensitive?: boolean;
};

export async function writeMemoryTopic(input: WriteMemoryTopicInput, options?: MemoryStoreOptions): Promise<MemoryWriteResult> {
  const root = resolveMemoryRoot(options);
  if (input.type !== undefined && !isMemoryType(input.type)) {
    throw new MemoryStoreError("invalid_type", "Memory type must be user, feedback, project or reference.");
  }
  const requestedSlug = input.slug !== undefined ? sanitizeMemorySlug(input.slug) : undefined;
  const fallbackSlugSource = input.title?.trim() || input.note?.trim() || input.body?.trim() || "memory";
  const slug = requestedSlug ?? sanitizeMemorySlug(fallbackSlugSource);
  if (!isSafeMemorySlug(slug)) throw new MemoryStoreError("invalid_slug", "Memory topic slug is not valid.");
  return withMemoryLock(root, async () => {
    const settings = await readMemorySettings(options);
    const note = input.note !== undefined ? singleLine(input.note) : undefined;
    const bodyOverride = input.body;
    const sensitivityText = [input.title, input.summary, note, bodyOverride].filter((part): part is string => typeof part === "string").join("\n");
    const classification = classifyMemorySensitivity(sensitivityText);
    const allowSensitive = input.allowSensitive === true || settings.includeSensitive;
    if (classification.level === "hard" && !allowSensitive) {
      throw new MemoryStoreError("sensitive_hard", "This memory looks like an identification number, criminal record or immigration status and was not saved.");
    }
    const existing = await readTopicInternal(slug, root);
    const type: MemoryType = input.type ?? existing?.topic.type ?? "user";
    const title = singleLine(input.title ?? existing?.topic.title ?? titleFromSlug(slug));
    const sensitive = input.sensitive === true || existing?.topic.sensitive === true || classification.level !== "none";
    const createdAt = existing?.topic.createdAt || nowIso(options);
    const updatedAt = nowIso(options);
    const bodyResult = (() => {
      if (bodyOverride !== undefined) {
        const nextBody = bodyOverride.trim();
        const changed = !existing || nextBody !== existing.body;
        return { body: nextBody, changed, consolidated: false };
      }
      if (note) {
        if (existing) {
          const merged = consolidateMemoryEntry(existing.body, note);
          const changed = merged.body !== existing.body;
          return { body: merged.body, changed, consolidated: merged.consolidated };
        }
        return { body: `- ${note}`, changed: true, consolidated: false };
      }
      return { body: existing?.body ?? "", changed: !existing, consolidated: false };
    })();
    const summary = truncateMemoryText(
      input.summary?.trim() || existing?.topic.summary || deriveSummaryFromBody(bodyResult.body, note || title),
      150,
    );
    const content = writeMemoryFrontmatter(
      {
        type,
        title,
        summary,
        ...(sensitive ? { sensitive: true } : {}),
        createdAt,
        updatedAt,
      },
      bodyResult.body,
    );
    await ensureMemoryWriteDirs(root);
    await writeFileAtomic(topicPath(root, slug), content);
    const topic: MemoryTopic = {
      slug,
      title,
      type,
      summary,
      sensitive,
      createdAt,
      updatedAt,
      path: `topics/${slug}.md`,
    };
    const rawIndex = await readMemoryIndexRaw(options);
    const pointer = formatIndexPointer(slug, summary || note || title);
    const lines = replacePointerLine(rawIndex.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"), slug, pointer);
    if (rawIndex === "") lines.splice(0, lines.length, "# Memory", "", pointer);
    const indexState = await writeMemoryIndex(root, lines);
    recordActivity(root, "write", slug, updatedAt);
    return {
      topic,
      body: bodyResult.body,
      created: !existing,
      changed: bodyResult.changed,
      consolidated: bodyResult.consolidated,
      indexOverCap: indexState.overCap,
      indexOverLines: indexState.overLines,
      indexOverBytes: indexState.overBytes,
      hint: indexState.overCap ? MEMORY_INDEX_OVER_CAP_HINT : null,
    };
  });
}

export async function deleteMemoryTopic(slug: string, options?: MemoryStoreOptions): Promise<{ deleted: boolean; indexOverCap: boolean; indexOverLines: boolean; indexOverBytes: boolean }> {
  const root = resolveMemoryRoot(options);
  if (!isSafeMemorySlug(slug)) return { deleted: false, indexOverCap: false, indexOverLines: false, indexOverBytes: false };
  return withMemoryLock(root, async () => {
    const existing = await readTopicInternal(slug, root);
    if (existing) await rm(topicPath(root, slug), { force: true });
    const rawIndex = await readMemoryIndexRaw(options);
    const lines = removePointerLine(rawIndex.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n"), slug);
    let indexState = measureMemoryIndex(rawIndex);
    if (rawIndex !== "") {
      if (lines.every((line) => line.trim() === "" || line.trim() === "# Memory")) {
        await ensureMemoryWriteDirs(root);
        await writeFileAtomic(memoryIndexPath(root), "# Memory\n");
        indexState = measureMemoryIndex("# Memory");
      } else {
        indexState = await writeMemoryIndex(root, lines);
      }
    }
    if (existing) recordActivity(root, "delete", slug, nowIso(options));
    return {
      deleted: Boolean(existing),
      indexOverCap: indexState.overCap,
      indexOverLines: indexState.overLines,
      indexOverBytes: indexState.overBytes,
    };
  });
}

export async function memoryStatus(options?: MemoryStoreOptions): Promise<MemoryStatus> {
  const root = resolveMemoryRoot(options);
  const [topics, index, settings] = await Promise.all([
    listMemoryTopics(options),
    readMemoryIndexView(options),
    readMemorySettings(options),
  ]);
  const activity = readMemoryActivity(root);
  return {
    ...activity,
    topicCount: topics.length,
    indexOverCap: index.overCap,
    indexLineCount: index.lineCount,
    indexByteLength: index.byteLength,
    sensitiveIncluded: settings.includeSensitive,
  };
}
