/**
 * Caption failure during speech. Captions are "failing" only when all of these hold:
 *   - the PiVoice session is open (no session = quiet church, closed on purpose: "waiting")
 *   - speech was heard in the last 30 s (music alone, or silence, never counts)
 *   - the Auditor stream is down, or it is up but no transcript has come back since the speech began or the
 *     stream last came up, and that has lasted GRACE_MS (90 s: an ordinary reconnect after an Auditor restart fits in it)
 * It is "ok" again as soon as transcripts flow. Pure logic: the caller passes the time and the current facts.
 */
export type CaptionWatchState = "ok" | "failing" | "waiting" | "unknown";

export interface CaptionWatchInput {
  configured: boolean;
  sessionOpen: boolean;
  /** PiVoice classified the current audio as speech (and the capture is running). */
  speechNow: boolean;
  /** The Auditor transcript stream is connected now. */
  streamConnected: boolean;
  /** Time (ms) of the last transcript pigateway received, or null. */
  lastTranscriptAt: number | null;
}

export interface CaptionStatus {
  state: CaptionWatchState;
  /** "stream_down" or "no_transcripts" while failing; null otherwise. */
  reason: "stream_down" | "no_transcripts" | null;
  /** When the failure began (ms), or null. */
  since: number | null;
}

export const SPEECH_WINDOW_MS = 30_000;
export const GRACE_MS = 90_000;

export class CaptionWatch {
  #lastSpeechAt: number | null = null;
  #speechStartedAt: number | null = null;
  #connectedSince: number | null = null;
  #disconnectedSince: number | null = null;

  observe(now: number, input: CaptionWatchInput): CaptionStatus {
    if (!input.configured) return { state: "unknown", reason: null, since: null };

    if (input.speechNow) {
      if (this.#lastSpeechAt === null || now - this.#lastSpeechAt > SPEECH_WINDOW_MS) this.#speechStartedAt = now;
      this.#lastSpeechAt = now;
    }
    if (input.streamConnected) {
      this.#connectedSince ??= now;
      this.#disconnectedSince = null;
    } else {
      this.#disconnectedSince ??= now;
      this.#connectedSince = null;
    }

    const speechActive = this.#lastSpeechAt !== null && now - this.#lastSpeechAt <= SPEECH_WINDOW_MS;
    if (!input.sessionOpen || !speechActive) return { state: "waiting", reason: null, since: null };

    if (!input.streamConnected) {
      const since = this.#disconnectedSince ?? now;
      return now - since >= GRACE_MS ? { state: "failing", reason: "stream_down", since } : { state: "ok", reason: null, since: null };
    }
    const since = Math.max(this.#speechStartedAt ?? 0, input.lastTranscriptAt ?? 0, this.#connectedSince ?? 0);
    return now - since >= GRACE_MS ? { state: "failing", reason: "no_transcripts", since } : { state: "ok", reason: null, since: null };
  }
}
