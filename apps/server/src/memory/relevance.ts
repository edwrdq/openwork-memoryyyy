import { memoryTokens } from "./store.js";
import type { MemoryTopic } from "./types.js";

export type RelevanceOptions = {
  limit?: number;
  includeSensitive?: boolean;
};

export function selectRelevantTopics(query: string, topics: readonly MemoryTopic[], options: RelevanceOptions = {}): MemoryTopic[] {
  const terms = [...new Set(memoryTokens(query))];
  if (terms.length === 0) return [];
  const limit = Math.max(1, options.limit ?? 3);
  const minimumScore = terms.length >= 5 ? 2 : 1;
  const scored: Array<{ topic: MemoryTopic; score: number }> = [];
  for (const topic of topics) {
    if (topic.sensitive && options.includeSensitive !== true) continue;
    const titleTokens = new Set(memoryTokens(topic.title));
    const summaryTokens = new Set(memoryTokens(`${topic.slug.replace(/-/g, " ")} ${topic.summary}`));
    let score = 0;
    for (const term of terms) {
      if (titleTokens.has(term)) score += 2;
      else if (summaryTokens.has(term)) score += 1;
    }
    if (score >= minimumScore) scored.push({ topic, score });
  }
  scored.sort((left, right) => right.score - left.score || right.topic.updatedAt.localeCompare(left.topic.updatedAt));
  return scored.slice(0, limit).map((entry) => entry.topic);
}
