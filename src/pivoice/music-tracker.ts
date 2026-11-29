/**
 * Turns pivoice's music label into `sound.music` start/end events for the gateway bus.
 * The label is a spectral heuristic (not a trained model). pigateway only drops flicker: a new label must
 * hold for `debounceMs` before it is sent. The hold for the music caption (minSeconds) is in pitube.
 * `at` is pivoice's capture clock (ms) at the first observation of the new label.
 */

import type { TimingLog } from "../timing-log.js";

export interface SoundMusicEvent {
  state: "start" | "end";
  at: number;
  confidence: number | null;
}

export interface MusicObservation {
  connected: boolean;
  stale: boolean;
  classification: string;
  confidence: number | null;
  timestampMs: number | null;
}

export interface SoundMusicTrackerOptions {
  emit: (event: SoundMusicEvent) => void;
  timing?: TimingLog;
  debounceMs?: number;
  now?: () => number;
}

export class SoundMusicTracker {
  #active = false;
  #pending: { music: boolean; sinceMs: number; atMs: number; confidence: number | null } | null = null;
  readonly #debounceMs: number;
  readonly #now: () => number;

  constructor(private readonly options: SoundMusicTrackerOptions) {
    this.#debounceMs = options.debounceMs ?? 1500;
    this.#now = options.now ?? Date.now;
  }

  get active(): boolean {
    return this.#active;
  }

  observe(state: MusicObservation): void {
    // No live signal: music cannot be told apart from silence, so it is not music.
    const music = state.connected && !state.stale && state.classification === "music";
    if (music === this.#active) {
      this.#pending = null;
      return;
    }
    const now = this.#now();
    const atMs = state.timestampMs ?? now;
    if (!this.#pending || this.#pending.music !== music) {
      this.#pending = { music, sinceMs: now, atMs, confidence: state.confidence };
    }
    if (now - this.#pending.sinceMs < this.#debounceMs) return;
    const pending = this.#pending;
    this.#pending = null;
    this.#active = music;
    const event: SoundMusicEvent = { state: music ? "start" : "end", at: pending.atMs, confidence: pending.confidence };
    this.options.timing?.record("sound_music", { ...event });
    this.options.emit(event);
  }
}
