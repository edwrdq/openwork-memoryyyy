export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export type MemoryTopic = {
  slug: string;
  title: string;
  type: MemoryType;
  summary: string;
  sensitive: boolean;
  createdAt: string;
  updatedAt: string;
  path: string;
};

export type MemoryTopicFile = {
  topic: MemoryTopic;
  body: string;
};

export type MemorySettings = {
  includeSensitive: boolean;
};

export type MemoryActivity = {
  lastReadAt: string | null;
  lastWriteAt: string | null;
  lastAction: string | null;
  lastTopic: string | null;
};

export type MemoryStatus = MemoryActivity & {
  topicCount: number;
  indexOverCap: boolean;
  indexLineCount: number;
  indexByteLength: number;
  sensitiveIncluded: boolean;
};

export type MemoryIndexView = {
  content: string;
  lineCount: number;
  byteLength: number;
  maxLines: number;
  maxBytes: number;
  truncated: boolean;
  overCap: boolean;
  overLines: boolean;
  overBytes: boolean;
};

export type MemoryWriteResult = {
  topic: MemoryTopic;
  body: string;
  created: boolean;
  changed: boolean;
  consolidated: boolean;
  indexOverCap: boolean;
  indexOverLines: boolean;
  indexOverBytes: boolean;
  hint: string | null;
};

export type MemoryTopicSearchHit = {
  source: "topic";
  path: string;
  topic: string;
  title: string;
  type: MemoryType;
  snippet: string;
  score: number;
};

export type MemoryTranscriptSearchHit = {
  source: "transcript";
  path: string;
  title: string;
  snippet: string;
  score: number;
};

export type MemorySearchResult = MemoryTopicSearchHit | MemoryTranscriptSearchHit;

export type ExtractionDecision = {
  remember: boolean;
  type?: MemoryType;
  topic?: string;
  title?: string;
  summary?: string;
  note?: string;
  sensitive?: boolean;
};

export type MemoryExtractionOutcome = {
  remembered: boolean;
  skipped:
    | "rate_limited"
    | "trivial"
    | "not_remembered"
    | "sensitive_hard"
    | "model_unavailable"
    | "error"
    | null;
  topic?: string;
  title?: string;
  type?: MemoryType;
  note?: string;
  sensitive?: boolean;
  indexOverCap?: boolean;
  message?: string;
};
