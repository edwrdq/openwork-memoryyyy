export type MemoryEventKind = "read" | "written" | "deleted" | "settings";

export type MemoryEvent = {
  seq: number;
  at: string;
  kind: MemoryEventKind;
  topic: string | null;
};

export type MemoryEventPage = {
  items: MemoryEvent[];
  cursor: number;
  lastWriteSeq: number;
};

export class MemoryEventStore {
  private sequence = 0;
  private lastWriteSequence = 0;
  private readonly events: MemoryEvent[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 100) {
    this.maxSize = maxSize;
  }

  record(kind: MemoryEventKind, topic: string | null, at = new Date().toISOString()): MemoryEvent {
    const event: MemoryEvent = { seq: ++this.sequence, at, kind, topic };
    if (kind === "written" || kind === "deleted") this.lastWriteSequence = event.seq;
    this.events.push(event);
    if (this.events.length > this.maxSize) this.events.splice(0, this.events.length - this.maxSize);
    return event;
  }

  list(since = 0): MemoryEventPage {
    const cursor = Number.isSafeInteger(since) && since > 0 ? since : 0;
    return {
      items: this.events.filter((event) => event.seq > cursor),
      cursor: this.sequence,
      lastWriteSeq: this.lastWriteSequence,
    };
  }
}
