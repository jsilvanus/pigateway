import type { CaptionSendInput } from "./caption-send-watch.js";
/**
 * YouTube live status, written by pitube (the only YouTube connection) and read by
 * everything else, e.g. pitally. The gateway never talks to YouTube itself.
 *
 * The writer says how long its reading is good for (ttlMs). Once the gateway has
 * not heard from pitube for that long, the state reads as "unknown".
 */

export type YoutubeLiveState = "live" | "offline" | "unknown";

export const MIN_TTL_MS = 1000;
export const MAX_TTL_MS = 3_600_000;

export type BroadcastReadinessState = "none" | "not_ready" | "ready" | "live" | "ended" | "unknown";

/** Readiness of the selected broadcast, as pitube reports it. Plain words only; no keys or URLs. */
export interface BroadcastReadinessInput {
  state: BroadcastReadinessState;
  id: string | null;
  title: string | null;
  startsAt: string | null;
  missing: string[];
  encoder: "sending" | "not_sending" | "unknown";
}

export interface YoutubeStatusInput {
  state: YoutubeLiveState;
  detail?: string;
  broadcast?: BroadcastReadinessInput;
  /** Whether captions reach YouTube, from pitube's own POST results (see caption-send-watch.ts). */
  captionSend?: CaptionSendInput;
  /** Epoch ms on the sender's clock. */
  checkedAt: number;
  ttlMs: number;
}

export interface YoutubeStatusRecord extends YoutubeStatusInput {
  /** Epoch ms on the gateway's clock. */
  receivedAt: number;
}

const READINESS_STATES: readonly string[] = ["none", "not_ready", "ready", "live", "ended", "unknown"];
const ENCODER_STATES: readonly string[] = ["sending", "not_sending", "unknown"];

const shortText = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;

/** Lenient: a broadcast summary that does not check out is dropped, never the whole status. */
export function parseBroadcastReadiness(raw: unknown): BroadcastReadinessInput | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.state !== "string" || !READINESS_STATES.includes(o.state)) return undefined;
  const missing = Array.isArray(o.missing)
    ? o.missing.filter((m): m is string => typeof m === "string").slice(0, 5).map((m) => m.slice(0, 100))
    : [];
  return {
    state: o.state as BroadcastReadinessState,
    id: shortText(o.id, 100),
    title: shortText(o.title, 200),
    startsAt: shortText(o.startsAt, 40),
    missing,
    encoder: typeof o.encoder === "string" && ENCODER_STATES.includes(o.encoder) ? (o.encoder as BroadcastReadinessInput["encoder"]) : "unknown"
  };
}

/** Lenient: caption send figures that do not check out are dropped, never the whole status. */
export function parseCaptionSend(raw: unknown): CaptionSendInput | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const accepted = count(o.accepted);
  const failures = count(o.consecutiveFailures);
  if (accepted === null || failures === null) return undefined;
  return {
    accepted,
    consecutiveFailures: failures,
    lastOkAt: time(o.lastOkAt),
    lastFailAt: time(o.lastFailAt),
    lastStatusCode: typeof o.lastStatusCode === "number" ? o.lastStatusCode : null,
    lastError: shortText(o.lastError, 160),
  };
}

export type YoutubeStatusParse =
  | { ok: true; value: YoutubeStatusInput }
  | { ok: false; message: string };

export function parseYoutubeStatus(body: unknown): YoutubeStatusParse {
  if (typeof body !== "object" || body === null) return { ok: false, message: "Body must be an object" };
  const { state, detail, checkedAt, ttlMs } = body as Record<string, unknown>;
  if (state !== "live" && state !== "offline" && state !== "unknown") {
    return { ok: false, message: 'state must be "live", "offline" or "unknown"' };
  }
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt < 0) {
    return { ok: false, message: "checkedAt must be epoch milliseconds" };
  }
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
    return { ok: false, message: `ttlMs must be an integer between ${MIN_TTL_MS} and ${MAX_TTL_MS}` };
  }
  if (detail !== undefined && (typeof detail !== "string" || detail.length > 500)) {
    return { ok: false, message: "detail must be a string of at most 500 characters" };
  }
  const broadcast = parseBroadcastReadiness((body as Record<string, unknown>).broadcast);
  const captionSend = parseCaptionSend((body as Record<string, unknown>).captionSend);
  return {
    ok: true,
    value: { state, checkedAt, ttlMs, ...(detail !== undefined && { detail }), ...(broadcast && { broadcast }), ...(captionSend && { captionSend }) },
  };
}

export interface YoutubeStatusStoreOptions {
  now?: () => number;
  onChange?: (record: YoutubeStatusRecord) => void;
}

export class YoutubeStatusStore {
  private record: YoutubeStatusRecord | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: YoutubeStatusStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** The stored record, or "unknown" when none arrived or the last one has expired. */
  get(): YoutubeStatusRecord {
    if (!this.record) return { state: "unknown", checkedAt: 0, ttlMs: 0, receivedAt: 0 };
    if (this.record.state !== "unknown" && this.now() >= this.record.receivedAt + this.record.ttlMs) {
      const { broadcast: _expired, captionSend: _expiredSend, ...rest } = this.record;
      return { ...rest, state: "unknown", detail: "expired" };
    }
    return this.record;
  }

  set(input: YoutubeStatusInput): YoutubeStatusRecord {
    const before = this.get();
    this.record = { ...input, receivedAt: this.now() };
    this.arm();
    const after = this.get();
    if (before.state !== after.state || before.detail !== after.detail || before.checkedAt !== after.checkedAt) {
      this.options.onChange?.(after);
    }
    return this.record;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Publish the move to "unknown" when the reading runs out. */
  private arm(): void {
    this.stop();
    if (!this.record) return;
    const left = this.record.receivedAt + this.record.ttlMs - this.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.options.onChange?.(this.get());
    }, Math.max(left, 0) + 5);
    this.timer.unref?.();
  }
}
