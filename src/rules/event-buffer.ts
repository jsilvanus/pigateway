/**
 * Ring buffer of the last bus events, kept whether or not any rule is interested (bite 7). The dry-run replay reads it.
 *
 * Transcript and translation events are stored as metadata only: their text fields are dropped before the event
 * enters the buffer, so spoken or translated words are never held here. Only the keys listed below survive.
 */

/** How many bus events the buffer keeps. */
export const EVENT_BUFFER_SIZE = 200;

export interface BufferedEvent {
  type: string;
  /** Payload as stored: redacted for transcript and translation. */
  data: unknown;
  /** Epoch ms, from the engine clock when the event arrived. */
  at: number;
}

const METADATA_KEYS: Readonly<Record<string, readonly string[]>> = {
  transcript: ["epoch", "seq", "session", "language", "startedAt", "endedAt", "source", "auditorSeq"],
  translation: ["epoch", "seq", "sourceId", "sourceKey", "sourceSeq", "session", "source", "lang"],
};

/**
 * Returns the payload a rule may see for this event type. For transcript and translation only the metadata keys are
 * kept (no text); any other type passes through unchanged.
 */
export function redactEventData(type: string, data: unknown): unknown {
  const keys = METADATA_KEYS[type];
  if (keys === undefined) return data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const source = data as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

export class EventRingBuffer {
  private readonly items: BufferedEvent[] = [];
  private readonly capacity: number;

  constructor(capacity: number = EVENT_BUFFER_SIZE) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("event buffer capacity must be a positive integer");
    this.capacity = capacity;
  }

  /** Stores the event, redacted for its type, and drops the oldest when full. */
  push(type: string, data: unknown, at: number): void {
    this.items.push({ type, data: redactEventData(type, data), at });
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }

  /** Oldest first. A copy, so the caller cannot change the buffer. */
  snapshot(): BufferedEvent[] {
    return this.items.map((item) => ({ ...item }));
  }

  get size(): number {
    return this.items.length;
  }
}
