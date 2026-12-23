import type { FastifyBaseLogger } from "fastify";
import { outboundAuth, type LevelKeys } from "../access/outbound.js";
import type { PiVoiceTelemetry } from "./telemetry.js";

export interface PiVoiceActivityOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  levelKeys?: LevelKeys | undefined;
  idleCloseSeconds: number;
  startWhen?: "speech" | "speech_or_music";
  fetchFn?: typeof fetch;
  logger?: FastifyBaseLogger;
  onChange?: (state: PiVoiceActivityState) => void;
  /** Transcript delivery requested for sessions this coordinator opens, forwarded to the Auditor by PiVoice. */
  delivery?: { mode: "sse" } | { mode: "push"; url: string; token?: string | undefined } | undefined;
  /** Called with the Auditor session id once PiVoice opened a session, and with null when it closed. */
  onSession?: (sessionId: string | null) => void;
  /** How often PiVoice's own session view is compared with this record. 0 turns the check off. Default 10 s. */
  reconcileIntervalMs?: number;
}

export interface PiVoiceActivityState {
  configured: boolean;
  session: "closed" | "starting" | "open" | "stopping" | "error";
  trigger: "speech" | "music" | null;
  idleCloseSeconds: number;
  lastActivityAt: string | null;
  lastError: string | null;
  /** When the next start attempt is allowed after a failure (ISO), null when none is scheduled. */
  nextAttemptAt: string | null;
}

/** How often the session record is checked against PiVoice's own view (see reconcile). */
export const RECONCILE_INTERVAL_MS = 10_000;

/** Start retries after a failure: first wait, doubling per failure, capped. */
export const START_BACKOFF_BASE_MS = 5_000;
export const START_BACKOFF_CAP_MS = 300_000;

/** The backoff after `failures` consecutive failed starts, at least the Retry-After the peer asked for. */
export function startBackoffMs(failures: number, retryAfterMs = 0): number {
  const exponential = Math.min(START_BACKOFF_CAP_MS, START_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
  return Math.min(START_BACKOFF_CAP_MS, Math.max(exponential, retryAfterMs));
}

/** A failed PiVoice control call, carrying the HTTP status and any Retry-After the peer sent. */
export class PiVoiceControlError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterMs: number;
  constructor(message: string, status: number, code: string | null, retryAfterMs: number) {
    super(message);
    this.name = "PiVoiceControlError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** PiGateway owns activity-triggered session start/stop and the idle-close timer.
 * Audio never passes through this coordinator; PiVoice submits pre-roll to Auditor.
 */
export class PiVoiceActivityCoordinator {
  readonly #options: PiVoiceActivityOptions;
  readonly #fetch: typeof fetch;
  #state: PiVoiceActivityState;
  #idleTimer: NodeJS.Timeout | null = null;
  #active = false;
  #captureAvailable = false;
  #operation: Promise<unknown> | null = null;
  #retryAt = 0;
  #failures = 0;
  #lastLoggedError: string | null = null;
  #latestTrigger: "speech" | "music" = "speech";
  /** The Auditor session id this record follows, as last opened or adopted. */
  #sessionId: string | null = null;
  #reconcileTimer: NodeJS.Timeout | null = null;
  #reconciling = false;

  constructor(options: PiVoiceActivityOptions) {
    this.#options = options;
    this.#fetch = options.fetchFn ?? fetch;
    const interval = options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS;
    if (options.baseUrl && interval > 0) {
      this.#reconcileTimer = setInterval(() => {
        void this.reconcile().catch((err: unknown) => this.#options.logger?.warn({ event: "pivoice_session_reconcile_failed", component: "pivoice", err }, "PiVoice session check failed"));
      }, interval);
      this.#reconcileTimer.unref?.();
    }
    this.#state = {
      configured: Boolean(options.baseUrl),
      session: "closed",
      trigger: null,
      idleCloseSeconds: options.idleCloseSeconds,
      lastActivityAt: null,
      lastError: null,
      nextAttemptAt: null
    };
  }

  getState(): PiVoiceActivityState {
    return { ...this.#state };
  }

  setIdleCloseSeconds(seconds: number): PiVoiceActivityState {
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
      throw new RangeError("idleCloseSeconds must be an integer from 0 to 3600");
    }
    this.#state.idleCloseSeconds = seconds;
    this.#clearTimer();
    this.#publish();
    if (!this.#active) this.#scheduleClose();
    return this.getState();
  }

  observe(telemetry: PiVoiceTelemetry): void {
    if (!this.#options.baseUrl) return;
    const wasActive = this.#active;
    this.#captureAvailable = telemetry.connected && !telemetry.stale && telemetry.capture.state === "running";
    const activity = this.#captureAvailable ? telemetry.classification : "silence";
    const matchesTrigger = activity === "speech" || (activity === "music" && (this.#options.startWhen ?? "speech_or_music") === "speech_or_music");
    if (matchesTrigger) {
      this.#latestTrigger = activity;
      this.#active = true;
      this.#state.lastActivityAt = new Date().toISOString();
      this.#state.lastError = null;
      this.#clearTimer();
      if (this.#state.session === "closed" || this.#state.session === "error") {
        void this.#start(activity);
      } else if (this.#state.session === "open" && this.#state.idleCloseSeconds > 0) {
        this.#scheduleClose();
      }
      return;
    }
    this.#active = false;
    if (wasActive && this.#state.session === "open" && this.#state.idleCloseSeconds > 0) this.#scheduleClose();
    if (!telemetry.connected || telemetry.capture.state === "stopped" || telemetry.capture.state === "error") {
      if (this.#state.session === "open") void this.#stop("capture-stopped");
    }
  }

  async close(): Promise<void> {
    this.#clearTimer();
    if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
    this.#reconcileTimer = null;
    this.#active = false;
    if (this.#operation) await this.#operation.catch(() => undefined);
    if (this.#state.session === "open") await this.#stop("gateway-shutdown");
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...extra, ...outboundAuth(this.#options.token, this.#options.levelKeys) };
  }

  async #request(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.#options.baseUrl) throw new Error("PiVoice API URL is not configured");
    const response = await this.#fetch(`${this.#options.baseUrl.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers: this.#headers({ "content-type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      let code: string | null = null;
      try {
        const parsed = JSON.parse(detail) as { error?: { code?: unknown } };
        if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      } catch {
        // Not JSON: the raw text is the detail.
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw new PiVoiceControlError(
        `PiVoice control failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 160)}` : ""}`,
        response.status,
        code,
        retryAfterMs
      );
    }
    const parsed: unknown = await response.json().catch(() => ({}));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  }

  async #start(trigger: "speech" | "music"): Promise<void> {
    if (this.#operation || this.#state.session === "open") return;
    const now = Date.now();
    if (now < this.#retryAt) return;
    this.#retryAt = now + START_BACKOFF_BASE_MS;
    this.#state.nextAttemptAt = null;
    this.#state.session = "starting";
    this.#state.trigger = trigger;
    this.#publish();
    this.#operation = this.#request("/api/v1/activity/session/start", { trigger, ...(this.#options.delivery ? { delivery: this.#options.delivery } : {}) });
    try {
      const started = (await this.#operation) as Record<string, unknown>;
      const sessionId = started.sessionId ?? started.session_id ?? started.id;
      this.#sessionId = typeof sessionId === "string" && sessionId ? sessionId : null;
      if (typeof sessionId === "string" && sessionId) this.#options.onSession?.(sessionId);
      this.#options.logger?.info(
        { event: "pivoice_session_open", component: "pivoice", trigger, session: typeof sessionId === "string" ? sessionId : null, attempt: this.#failures + 1 },
        "PiVoice activity session open"
      );
      this.#state.session = "open";
      this.#state.lastError = null;
      this.#failures = 0;
      this.#retryAt = 0;
      this.#lastLoggedError = null;
      this.#publish();
      if (!this.#captureAvailable) {
        // The finally block closes the just-opened session after releasing #operation.
      } else if (!this.#active) {
        this.#scheduleClose();
      }
    } catch (error) {
      this.#state.session = "error";
      this.#state.lastError = error instanceof Error ? error.message : String(error);
      this.#recordStartFailure(error, Date.now());
      this.#publish();
    } finally {
      this.#operation = null;
      if (this.#state.session === "open" && !this.#captureAvailable) void this.#stop("capture-unavailable-during-start");
      else if (this.#state.session === "open" && !this.#active) this.#scheduleClose();
    }
  }

  /** Schedules the next start after a failure and logs only when the message changes or the backoff doubles. */
  #recordStartFailure(error: unknown, now: number): void {
    this.#failures += 1;
    const retryAfterMs = error instanceof PiVoiceControlError ? error.retryAfterMs : 0;
    const waitMs = startBackoffMs(this.#failures, retryAfterMs);
    this.#retryAt = now + waitMs;
    this.#state.nextAttemptAt = new Date(this.#retryAt).toISOString();
    const message = this.#state.lastError ?? "unknown error";
    const isPowerOfTwo = (this.#failures & (this.#failures - 1)) === 0;
    if (message !== this.#lastLoggedError || isPowerOfTwo) {
      this.#lastLoggedError = message;
      this.#options.logger?.warn(
        { event: "pivoice_session_start_failed", component: "pivoice", failures: this.#failures, retryInMs: waitMs, status: error instanceof PiVoiceControlError ? error.status : undefined, code: error instanceof PiVoiceControlError ? error.code : undefined },
        `Unable to start PiVoice activity session (${message}); next attempt in ${Math.round(waitMs / 1000)} s`
      );
    }
  }

  async #stop(reason: string): Promise<void> {
    if (this.#operation || this.#state.session !== "open") return;
    this.#clearTimer();
    this.#state.session = "stopping";
    this.#publish();
    this.#operation = this.#request("/api/v1/activity/session/stop", { reason });
    try {
      await this.#operation;
      this.#sessionId = null;
      this.#options.onSession?.(null);
      this.#options.logger?.info({ event: "pivoice_session_closed", component: "pivoice", reason }, "PiVoice activity session closed");
      this.#state.session = "closed";
      this.#state.trigger = null;
      this.#state.lastError = null;
      this.#publish();
    } catch (error) {
      this.#state.session = "error";
      this.#state.lastError = error instanceof Error ? error.message : String(error);
      this.#options.logger?.warn({ event: "pivoice_session_stop_failed", component: "pivoice", reason, err: error }, "Unable to stop PiVoice activity session");
      this.#publish();
    } finally {
      this.#operation = null;
      if (this.#state.session === "closed" && this.#active) void this.#start(this.#latestTrigger);
    }
  }

  /**
   * Compares this record with PiVoice's own view of its Auditor session, and heals it when they disagree:
   * - open here, PiVoice runs none (the Auditor restarted or closed it): close the record, reopen if speech is active;
   * - open here, PiVoice runs another id: follow that one;
   * - closed or failed here, PiVoice already runs one: adopt it;
   * - failed here, PiVoice runs none: close the record, and retry the start if speech is active (the start backoff still applies, Retry-After included).
   * When PiVoice cannot be asked, nothing changes.
   */
  async reconcile(): Promise<void> {
    if (!this.#options.baseUrl || this.#reconciling || this.#operation) return;
    const state = this.#state.session;
    if (state !== "open" && state !== "closed" && state !== "error") return;
    this.#reconciling = true;
    try {
      const pivoice = await this.#pivoiceSession();
      if (pivoice === undefined || this.#operation || this.#state.session !== state) return;
      if (state === "open") {
        if (this.#sessionId === null || pivoice === this.#sessionId) return;
        const previous = this.#sessionId;
        this.#clearTimer();
        this.#sessionId = null;
        this.#state.session = "closed";
        this.#state.trigger = null;
        this.#options.onSession?.(null);
        if (pivoice) {
          this.#adopt(pivoice, previous, "replaced");
          return;
        }
        this.#logHeal("closed", previous, null);
        this.#publish();
        if (this.#active) void this.#start(this.#latestTrigger);
        return;
      }
      if (pivoice) {
        this.#adopt(pivoice, null, "adopted");
        return;
      }
      if (state === "error") {
        this.#state.session = "closed";
        this.#state.lastError = null;
        this.#publish();
      }
      if (this.#active) void this.#start(this.#latestTrigger);
    } finally {
      this.#reconciling = false;
    }
  }

  #adopt(sessionId: string, previous: string | null, action: "adopted" | "replaced"): void {
    this.#sessionId = sessionId;
    this.#state.session = "open";
    this.#state.trigger = this.#state.trigger ?? this.#latestTrigger;
    this.#state.lastError = null;
    this.#state.nextAttemptAt = null;
    this.#failures = 0;
    this.#retryAt = 0;
    this.#lastLoggedError = null;
    this.#options.onSession?.(sessionId);
    this.#logHeal(action, previous, sessionId);
    this.#publish();
    if (!this.#active) this.#scheduleClose();
  }

  #logHeal(action: string, previousSession: string | null, session: string | null): void {
    this.#options.logger?.info(
      { event: "pivoice_session_healed", component: "pivoice", action, previousSession, session },
      `PiVoice session record healed (${action}): ${previousSession ?? "none"} -> ${session ?? "none"}`
    );
  }

  /** PiVoice's view of its Auditor session: the id, null when it runs none, undefined when it cannot be asked. */
  async #pivoiceSession(): Promise<string | null | undefined> {
    const base = (this.#options.baseUrl ?? "").replace(/\/$/, "");
    try {
      const response = await this.#fetch(`${base}/api/v1/status`, {
        method: "GET",
        headers: this.#headers(),
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) return undefined;
      const body = (await response.json().catch(() => null)) as { auditorLive?: { running?: unknown; sessionId?: unknown } } | null;
      const live = body?.auditorLive;
      if (!live || typeof live !== "object") return undefined;
      return live.running === true && typeof live.sessionId === "string" && live.sessionId ? live.sessionId : null;
    } catch {
      return undefined;
    }
  }

  #scheduleClose(): void {
    this.#clearTimer();
    const seconds = this.#state.idleCloseSeconds;
    if (seconds <= 0 || this.#active || this.#state.session !== "open") return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (!this.#active) void this.#stop("idle-timeout");
    }, seconds * 1000);
    this.#idleTimer.unref?.();
  }

  #clearTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #publish(): void {
    this.#options.onChange?.(this.getState());
  }
}

function parseRetryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
