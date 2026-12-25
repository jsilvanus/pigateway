/**
 * Faults that pinotify turns into operator-screen alerts. pigateway reads them and keeps them in memory:
 *   cameras - picam's freeze state per camera ("frozen" is a fault; "ok", "degraded" and "unknown" are not)
 *   timers  - the latest run result per pitimer timer, plus a short history of failed runs
 *
 * A failed run is kept in the history by its run id, so a failure that is followed by a success before the
 * next look is still reported. Reasons are short and carry no links, addresses or tokens (pitimer already
 * sanitises them). Nothing here is sent anywhere: pinotify reads the snapshot on its own poll.
 */

import { CaptionWatch, type CaptionStatus, type CaptionWatchInput } from "../transcripts/caption-watch.js";
import { CaptionSendWatch, type CaptionSendReading, type CaptionSendStatus } from "../youtube/caption-send-watch.js";

export type CameraFaultState = "ok" | "degraded" | "frozen" | "unknown";

export interface CameraFault {
  id: string;
  state: CameraFaultState;
}

export interface TimerResult {
  timerId: string;
  timerName: string;
  phase: string;
  runId: string;
  result: "ok" | "failed";
  finishedAt: string;
  reason?: string;
  oneTime: boolean;
}

export type TimerFailure = TimerResult & { result: "failed" };

export interface FaultSnapshot {
  checkedAt: string | null;
  cameras: CameraFault[];
  /** Caption failure during speech (see transcripts/caption-watch.ts). */
  captions: CaptionStatus;
  /** Captions that do not reach YouTube (see youtube/caption-send-watch.ts). */
  captionSend: CaptionSendStatus;
  timers: { latest: TimerResult[]; failures: TimerFailure[] };
  /** True when the last poll of picam or pitimer failed, so their states are not current. */
  stale: { cameras: boolean; timers: boolean };
}

export interface FaultPollerOptions {
  /** Reads what the caption send watch needs (in memory, no call). */
  readCaptionSend?: (() => CaptionSendReading) | undefined;
  /** Reads what the caption watch needs (in memory, no call). Undefined means captions stay "unknown". */
  readCaptions?: (() => CaptionWatchInput) | undefined;
  /** Camera ids to read from picam (cam1, cam2, ...). Empty means no camera faults. */
  cameraIds: string[];
  picamApiUrl?: string | undefined;
  /** Reads pitimer's last-results list. Undefined when pitimer is not configured. */
  readTimerResults?: (() => Promise<TimerResult[]>) | undefined;
  fetchFn?: typeof fetch | undefined;
  now?: () => number;
  intervalMs?: number;
  historyLimit?: number;
  logger?: { warn: (obj: unknown, msg: string) => void } | undefined;
}

const DEFAULT_INTERVAL_MS = 10_000;
const DEFAULT_HISTORY = 50;

export class FaultPoller {
  readonly #opts: FaultPollerOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = false;
  #snapshot: FaultSnapshot = {
    checkedAt: null,
    cameras: [],
    timers: { latest: [], failures: [] },
    captions: { state: "unknown", reason: null, since: null },
    captionSend: { state: "unknown", reason: null, consecutiveFailures: 0, lastError: null, since: null },
    stale: { cameras: false, timers: false },
  };
  readonly #history: TimerResult[] = [];
  readonly #captions = new CaptionWatch();
  readonly #sendWatch = new CaptionSendWatch();

  constructor(options: FaultPollerOptions) {
    this.#opts = options;
    this.#fetch = options.fetchFn ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#timer) return;
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), this.#opts.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  snapshot(): FaultSnapshot {
    return this.#snapshot;
  }

  /** One look at picam and pitimer. Safe to call directly (tests, or an immediate refresh). */
  async poll(): Promise<FaultSnapshot> {
    if (this.#running) return this.#snapshot;
    this.#running = true;
    try {
      const [cameras, timers] = await Promise.all([this.#readCameras(), this.#readTimers()]);
      const checkedAt = new Date(this.#now()).toISOString();
      this.#snapshot = {
        checkedAt,
        cameras: cameras.faults,
        captions: this.#readCaptions(),
        captionSend: this.#readCaptionSend(),
        timers: { latest: timers.latest, failures: this.#failures() },
        stale: { cameras: cameras.stale, timers: timers.stale },
      };
    } finally {
      this.#running = false;
    }
    return this.#snapshot;
  }

  #readCaptionSend(): CaptionSendStatus {
    const read = this.#opts.readCaptionSend;
    if (!read) return { state: "unknown", reason: null, consecutiveFailures: 0, lastError: null, since: null };
    return this.#sendWatch.observe(this.#now(), read());
  }

  #readCaptions(): CaptionStatus {
    const read = this.#opts.readCaptions;
    if (!read) return { state: "unknown", reason: null, since: null };
    return this.#captions.observe(this.#now(), read());
  }

  async #readCameras(): Promise<{ faults: CameraFault[]; stale: boolean }> {
    const base = this.#opts.picamApiUrl?.replace(/\/+$/, "");
    if (!base || this.#opts.cameraIds.length === 0) return { faults: [], stale: false };
    let stale = false;
    const faults: CameraFault[] = [];
    for (const id of this.#opts.cameraIds) {
      try {
        const res = await this.#fetch(`${base}/api/v1/cameras/${encodeURIComponent(id)}/health`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) throw new Error(`picam answered ${res.status}`);
        const body = (await res.json()) as { state?: unknown };
        const state: CameraFaultState =
          body.state === "frozen" ? "frozen" : body.state === "degraded" ? "degraded" : body.state === "ok" ? "ok" : "unknown";
        faults.push({ id, state });
      } catch (err) {
        stale = true;
        faults.push({ id, state: "unknown" });
        this.#opts.logger?.warn({ event: "fault_camera_read_failed", camera: id, err }, "Camera health could not be read");
      }
    }
    return { faults, stale };
  }

  async #readTimers(): Promise<{ latest: TimerResult[]; stale: boolean }> {
    const read = this.#opts.readTimerResults;
    if (!read) return { latest: [], stale: false };
    try {
      const latest = await read();
      for (const r of latest) this.#remember(r);
      return { latest, stale: false };
    } catch (err) {
      this.#opts.logger?.warn({ event: "fault_timer_read_failed", err }, "Timer results could not be read");
      return { latest: [], stale: true };
    }
  }

  #remember(r: TimerResult): void {
    if (r.result !== "failed") return;
    if (this.#history.some((h) => h.runId === r.runId)) return;
    this.#history.push(r);
    const limit = this.#opts.historyLimit ?? DEFAULT_HISTORY;
    if (this.#history.length > limit) this.#history.splice(0, this.#history.length - limit);
  }

  /** The remembered failed runs, oldest first. pinotify compares them with what it has already reported. */
  #failures(): TimerFailure[] {
    return this.#history.map((h) => ({ ...h, result: "failed" as const }));
  }
}
