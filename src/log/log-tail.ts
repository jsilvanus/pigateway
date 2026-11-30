/**
 * Recent log lines kept in memory, so the last minutes of the gateway can be read over the API
 * (GET /api/v1/logs) when journald is not at hand. Every line still goes to stdout unchanged.
 * Lines are the redacted JSON pino writes (see log/redact.ts), so no secret reaches the ring either.
 */

/** Pino numeric levels by name. */
export const LOG_LEVELS: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

export const LOG_TAIL_DEFAULT_SIZE = 2000;
/** A longer line is kept as a truncated stub; one huge line must not fill the ring. */
export const LOG_TAIL_MAX_LINE_BYTES = 4096;

export interface LogTailRecord {
  /** Increases by one per line since start; pass the last one as `since` to read on. */
  seq: number;
  time: number | null;
  level: string;
  levelValue: number;
  component: string | null;
  event: string | null;
  msg: string;
  /** The logged object without the fields above (already redacted by pino). */
  data: Record<string, unknown>;
  truncated?: true;
}

export interface LogTailQuery {
  since?: number;
  limit?: number;
  /** Lowest level to return, by name (default: all). */
  level?: string | undefined;
  component?: string | undefined;
}

export interface LogTailOptions {
  size?: number | undefined;
  write?: ((line: string) => void) | undefined;
}

const LEVEL_BY_VALUE = new Map(Object.entries(LOG_LEVELS).map(([name, value]) => [value, name]));

export class LogTail {
  readonly #size: number;
  readonly #write: (line: string) => void;
  readonly #ring: LogTailRecord[] = [];
  #seq = 0;

  constructor(options: LogTailOptions = {}) {
    this.#size = Math.max(1, options.size ?? LOG_TAIL_DEFAULT_SIZE);
    this.#write = options.write ?? ((line) => void process.stdout.write(line));
  }

  /**
   * A pino destination: receives one JSON line per log call, writes it to stdout and keeps it.
   * Passed to Fastify as `logger.stream`, so pino does not write to stdout on its own.
   */
  stream(): { write(line: string): void } {
    return { write: (line: string) => this.add(line) };
  }

  /** Adds one line (as pino wrote it). Exposed for tests and for other writers. */
  add(line: string): void {
    this.#write(line);
    const record = this.#parse(line);
    this.#ring.push(record);
    if (this.#ring.length > this.#size) this.#ring.shift();
  }

  /** Records after `since`, oldest first, at most `limit` (the newest ones), filtered by level and component. */
  records(query: LogTailQuery = {}): { records: LogTailRecord[]; last: number; oldest: number | null } {
    const since = query.since ?? 0;
    const limit = Math.min(Math.max(query.limit ?? 200, 1), 1000);
    const minLevel = query.level === undefined ? 0 : (LOG_LEVELS[query.level] ?? 0);
    const matching = this.#ring.filter(
      (r) => r.seq > since && r.levelValue >= minLevel && (query.component === undefined || r.component === query.component)
    );
    return {
      records: matching.slice(Math.max(0, matching.length - limit)),
      last: this.#seq,
      oldest: this.#ring[0]?.seq ?? null
    };
  }

  #parse(line: string): LogTailRecord {
    const seq = ++this.#seq;
    const raw = line.endsWith("\n") ? line.slice(0, -1) : line;
    if (Buffer.byteLength(raw, "utf8") > LOG_TAIL_MAX_LINE_BYTES) {
      return { seq, time: null, level: "info", levelValue: LOG_LEVELS.info ?? 30, component: null, event: null, msg: raw.slice(0, 200), data: {}, truncated: true };
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { seq, time: null, level: "info", levelValue: LOG_LEVELS.info ?? 30, component: null, event: null, msg: raw, data: {} };
    }
    // pid and hostname are the same on every line of this process: not worth the ring space.
    const { level, time, msg, component, event, pid: _pid, hostname: _hostname, ...data } = obj;
    const levelValue = typeof level === "number" ? level : LOG_LEVELS.info ?? 30;
    return {
      seq,
      time: typeof time === "number" ? time : null,
      level: LEVEL_BY_VALUE.get(levelValue) ?? String(levelValue),
      levelValue,
      component: typeof component === "string" ? component : null,
      event: typeof event === "string" ? event : null,
      msg: typeof msg === "string" ? msg : "",
      data
    };
  }
}
