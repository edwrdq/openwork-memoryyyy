export type MemoryCommand = { kind: "remember" } | { kind: "forget"; target: string | null };

const REMEMBER_PATTERNS: readonly RegExp[] = [
  /\b(?:please\s+)?(?:remember|memorize|note)\s+(?:this|that)\b/i,
  /\b(?:please\s+)?remember\s*[:\-]\s*\S/i,
  /\bremember that\b/i,
  /\bkeep\s+this\s+in\s+mind\b/i,
];

const FORGET_THIS_PATTERN = /\b(?:please\s+)?forget\s+(?:this|that|about\s+(?:this|that|it))\b/i;
const FORGET_TARGET_PATTERN = /^(?:please\s+)?forget\s+([^\n]+)$/i;

export function detectMemoryCommand(text: string): MemoryCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/\?\s*$/.test(trimmed)) return null;
  if (/\b(?:don'?t|never|not)\s+forget\b/i.test(trimmed)) return null;
  if (REMEMBER_PATTERNS.some((pattern) => pattern.test(trimmed))) return { kind: "remember" };
  if (FORGET_THIS_PATTERN.test(trimmed)) return { kind: "forget", target: null };
  const targetMatch = FORGET_TARGET_PATTERN.exec(trimmed.replace(/\s+/g, " "));
  if (!targetMatch) return null;
  const target = targetMatch[1]?.trim().replace(/[.!?]+$/, "").trim() ?? "";
  if (!target || /^(?:this|that|it)$/i.test(target)) return { kind: "forget", target: null };
  return { kind: "forget", target };
}

export function stripRememberPreamble(text: string): string {
  return text
    .replace(/^\s*(?:please\s+)?(?:remember|memorize|note)\s+(?:this|that)\s*[:\-]?\s*/i, "")
    .replace(/^\s*(?:please\s+)?remember\s*[:\-]\s*/i, "")
    .replace(/^\s*remember that\s*/i, "")
    .replace(/^\s*keep\s+this\s+in\s+mind\s*[:\-]?\s*/i, "")
    .trim();
}
