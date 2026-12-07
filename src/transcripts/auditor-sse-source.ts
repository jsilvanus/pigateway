import type { FastifyBaseLogger } from "fastify";
import type { TranscriptHub } from "./transcript-hub.js";
import type { TimingLog } from "../timing-log.js";
import type { SoundTagEventPayload } from "../events.js";

/** Checks an Auditor `sound` event; returns null for anything malformed (dropped, never thrown). */
export function parseSoundTagEvent(raw: unknown): SoundTagEventPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.event !== "start" && o.event !== "end") return null;
  if (typeof o.tag !== "string" || o.tag.length === 0 || o.tag.length > 40) return null;
  if (typeof o.label !== "string" || o.label.length === 0 || o.label.length > 60) return null;
  if (typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) return null;
  return { event: o.event, tag: o.tag, label: o.label, at: o.at };
}

export interface AuditorSseSourceOptions {
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  hub: TranscriptHub;
  fetchFn?: typeof fetch;
  logger?: FastifyBaseLogger | undefined;
  /** Dead-connection timeout; the Auditor sends a heartbeat every 15 s. */
  idleTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Timing log: auditor_sse open and close records (the close is also an info line, timing on or off). */
  timing?: TimingLog;
  /** Sound-classifier tags from the Auditor's `sound` events. Absent = ignored. */
  onSound?: (session: string, event: SoundTagEventPayload) => void;
}

/**
 * Pull delivery: follows one live Auditor session's SSE stream and feeds its transcripts to the hub.
 * The gateway only starts it for a session that PiVoice has just opened.
 */
export class AuditorSseSource {
  readonly #options: AuditorSseSourceOptions;
  readonly #fetch: typeof fetch;
  #session: string | null = null;
  #abort: AbortController | null = null;
  #stats = { connected: false, reconnects: 0, lastError: null as string | null, lastEventAt: null as string | null };

  constructor(options: AuditorSseSourceOptions) {
    this.#options = options;
    this.#fetch = options.fetchFn ?? fetch;
  }

  configured(): boolean {
    return Boolean(this.#options.baseUrl);
  }

  status() {
    return { configured: this.configured(), session: this.#session, ...this.#stats };
  }

  start(sessionId: string): void {
    if (!this.configured()) {
      // PiVoice opened a session but there is no Auditor URL to follow it on: say so, the captions stop here.
      this.#options.logger?.warn({ event: "auditor_sse_not_configured", component: "transcripts", session: sessionId }, "Transcript stream not followed: PIGATEWAY_AUDITOR_URL is unset");
      return;
    }
    if (this.#session === sessionId) return;
    this.stop();
    this.#session = sessionId;
    this.#options.logger?.info({ event: "auditor_sse_start", component: "transcripts", session: sessionId }, "following Auditor transcript stream");
    const abort = new AbortController();
    this.#abort = abort;
    void this.#run(sessionId, abort.signal);
  }

  stop(): void {
    if (this.#session !== null) {
      this.#options.logger?.info({ event: "auditor_sse_stop", component: "transcripts", session: this.#session }, "Auditor transcript stream stopped");
    }
    this.#abort?.abort();
    this.#abort = null;
    this.#session = null;
    this.#stats.connected = false;
  }

  async #run(session: string, signal: AbortSignal): Promise<void> {
    const base = (this.#options.baseUrl as string).replace(/\/+$/, "");
    const minBackoff = this.#options.minBackoffMs ?? 250;
    const maxBackoff = this.#options.maxBackoffMs ?? 5000;
    const idleMs = this.#options.idleTimeoutMs ?? 45_000;
    let backoff = minBackoff;
    let lastEventId: string | null = null;
    // Failed connects or dropped streams since the last successful open; drives the log lines.
    let attempt = 0;
    while (!signal.aborted) {
      // Lifetime of one connection: opened when the stream answers, closed with the reason it ended.
      let openedAt: number | null = null;
      let bytes = 0;
      let events = 0;
      const connection = new AbortController();
      const abortConnection = () => connection.abort();
      signal.addEventListener("abort", abortConnection, { once: true });
      let idleTimer: NodeJS.Timeout | undefined;
      const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => connection.abort(), idleMs);
        idleTimer.unref?.();
      };
      try {
        const headers: Record<string, string> = { accept: "text/event-stream" };
        if (this.#options.apiKey) headers.authorization = `Bearer ${this.#options.apiKey}`;
        if (lastEventId !== null) headers["last-event-id"] = lastEventId;
        armIdle();
        const response = await this.#fetch(`${base}/v1/live/${encodeURIComponent(session)}/events`, { headers, signal: connection.signal });
        if (response.status === 404 || response.status === 410) {
          // The session is gone; nothing to follow any more.
          this.#stats.lastError = `session ended (HTTP ${response.status})`;
          this.#options.logger?.info({ event: "auditor_sse_session_gone", component: "transcripts", session, status: response.status }, "Auditor session is gone; not following it any more");
          return;
        }
        if (!response.ok || !response.body) throw new Error(`Auditor events failed (HTTP ${response.status})`);
        this.#stats.connected = true;
        this.#stats.lastError = null;
        openedAt = Date.now();
        this.#options.logger?.info({ event: "auditor_sse_open", component: "transcripts", session, attempt: attempt + 1 }, "Auditor transcript stream open");
        attempt = 0;
        this.#options.timing?.record("auditor_sse", { event: "open", session, at: openedAt });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        let eventName = "message";
        let eventId: string | null = null;
        let data: string[] = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          armIdle();
          bytes += value.byteLength;
          pending += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = pending.indexOf("\n")) >= 0) {
            const line = pending.slice(0, newline).replace(/\r$/, "");
            pending = pending.slice(newline + 1);
            if (line === "") {
              if (data.length > 0 && eventName === "sound") {
                try {
                  const sound = parseSoundTagEvent(JSON.parse(data.join("\n")));
                  if (sound) this.#options.onSound?.(session, sound);
                } catch {
                  this.#stats.lastError = "unparseable sound event";
                }
              }
              if (data.length > 0 && eventName === "transcript") {
                try {
                  this.#options.hub.ingest(session, [JSON.parse(data.join("\n"))], "sse");
                  events++;
                  this.#stats.lastEventAt = new Date().toISOString();
                  backoff = minBackoff;
                } catch {
                  this.#stats.lastError = "unparseable transcript event";
                }
              }
              if (eventId !== null) lastEventId = eventId;
              eventName = "message";
              eventId = null;
              data = [];
            } else if (line.startsWith("id:")) eventId = line.slice(3).trim();
            else if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
        }
        if (!signal.aborted) throw new Error("Auditor event stream ended");
      } catch (error) {
        if (signal.aborted) return;
        this.#stats.lastError = error instanceof Error ? error.message : String(error);
        attempt++;
        this.#options.logger?.warn(
          { event: "auditor_sse_error", component: "transcripts", session, attempt, err: error },
          "Auditor transcript stream interrupted"
        );
      } finally {
        clearTimeout(idleTimer);
        signal.removeEventListener("abort", abortConnection);
        this.#stats.connected = false;
        if (openedAt !== null) {
          const at = Date.now();
          const lifetimeMs = at - openedAt;
          const reason = signal.aborted ? "stopped" : this.#stats.lastError ?? "ended";
          this.#options.logger?.info({ event: "auditor_sse_close", component: "transcripts", session, lifetimeMs, bytes, events, reason }, "auditor SSE closed");
          this.#options.timing?.record("auditor_sse", { event: "close", session, at, lifetimeMs, bytes, events, reason });
        }
      }
      if (signal.aborted) return;
      this.#stats.reconnects++;
      const wait = backoff + Math.random() * backoff * 0.25;
      this.#options.logger?.info({ event: "auditor_sse_reconnect", component: "transcripts", session, attempt, waitMs: Math.round(wait) }, "Auditor transcript stream reconnect scheduled");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        timer.unref?.();
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      backoff = Math.min(maxBackoff, backoff * 2);
    }
  }
}
