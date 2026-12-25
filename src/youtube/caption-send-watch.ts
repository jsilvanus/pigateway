/**
 * Captions that do not reach YouTube. pitube reports, from the POSTs it already made, how many failed in a row and
 * when the last caption was accepted. This watch says "failing" only when either:
 *   - three or more POSTs failed in a row (one failed try stays quiet), or
 *   - the broadcast is live, transcripts keep coming, and no caption has been accepted for 120 s since going live
 *     (or since the last accepted one).
 * It is "waiting" when the broadcast is not live, and "ok" again at the next accepted caption. Nothing here calls YouTube.
 */
export type CaptionSendState = "ok" | "failing" | "waiting" | "unknown";

export interface CaptionSendInput {
  accepted: number;
  consecutiveFailures: number;
  lastOkAt: number | null;
  lastFailAt: number | null;
  lastStatusCode: number | null;
  lastError: string | null;
}

export interface CaptionSendReading {
  /** pitube's report, or undefined when none (or expired). */
  captionSend: CaptionSendInput | undefined;
  /** The selected broadcast is live now. */
  live: boolean;
  /** Time (ms) of the last transcript pigateway received, or null. */
  lastTranscriptAt: number | null;
}

export interface CaptionSendStatus {
  state: CaptionSendState;
  reason: "rejected" | "no_accepted_caption" | null;
  consecutiveFailures: number;
  lastError: string | null;
  since: number | null;
}

export const FAILURES_IN_A_ROW = 3;
export const NO_ACCEPTED_MS = 120_000;
export const TRANSCRIPT_FRESH_MS = 60_000;

export class CaptionSendWatch {
  #liveSince: number | null = null;

  observe(now: number, reading: CaptionSendReading): CaptionSendStatus {
    const none = (state: CaptionSendState): CaptionSendStatus => ({ state, reason: null, consecutiveFailures: 0, lastError: null, since: null });
    const send = reading.captionSend;
    if (!send) return none("unknown");
    if (!reading.live) {
      this.#liveSince = null;
      return none("waiting");
    }
    this.#liveSince ??= now;

    const base = { consecutiveFailures: send.consecutiveFailures, lastError: send.lastError };
    if (send.consecutiveFailures >= FAILURES_IN_A_ROW) {
      return { state: "failing", reason: "rejected", ...base, since: send.lastFailAt };
    }
    const transcriptsFlow = reading.lastTranscriptAt !== null && now - reading.lastTranscriptAt <= TRANSCRIPT_FRESH_MS;
    const sinceOk = Math.max(send.lastOkAt ?? 0, this.#liveSince);
    if (transcriptsFlow && now - sinceOk >= NO_ACCEPTED_MS) {
      return { state: "failing", reason: "no_accepted_caption", ...base, since: sinceOk };
    }
    return { state: "ok", reason: null, ...base, since: null };
  }
}
