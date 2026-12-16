import { buildFrontmatter, parseFrontmatter } from "../frontmatter.js";
import { isRecord } from "../workspace-kv-store.js";
import { MEMORY_TYPES, type MemoryType } from "./types.js";

export type MemoryFrontmatter = {
  type: MemoryType;
  title: string;
  summary?: string;
  sensitive?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && MEMORY_TYPES.some((type) => type === value);
}

export function normalizeMemoryType(value: unknown, fallback: MemoryType = "user"): MemoryType {
  return isMemoryType(value) ? value : fallback;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readMemoryFrontmatter(content: string, fallbackTitle: string): { frontmatter: MemoryFrontmatter; body: string } {
  const parsed = parseFrontmatter(content);
  const data = isRecord(parsed.data) ? parsed.data : {};
  const sensitive = data.sensitive === true;
  const summary = optionalString(data.summary);
  const createdAt = optionalString(data.createdAt);
  const updatedAt = optionalString(data.updatedAt);
  return {
    frontmatter: {
      type: normalizeMemoryType(data.type),
      title: optionalString(data.title) ?? fallbackTitle,
      ...(summary ? { summary } : {}),
      ...(sensitive ? { sensitive: true } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
    body: parsed.body.replace(/^\r?\n/, "").trimEnd(),
  };
}

export function writeMemoryFrontmatter(frontmatter: MemoryFrontmatter, body: string): string {
  const data: Record<string, unknown> = {
    type: frontmatter.type,
    title: frontmatter.title,
    ...(frontmatter.summary ? { summary: frontmatter.summary } : {}),
    ...(frontmatter.sensitive ? { sensitive: true } : {}),
    ...(frontmatter.createdAt ? { createdAt: frontmatter.createdAt } : {}),
    ...(frontmatter.updatedAt ? { updatedAt: frontmatter.updatedAt } : {}),
  };
  return `${buildFrontmatter(data)}\n${body.trim()}\n`;
}
