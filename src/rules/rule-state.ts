import { parseDuration, WEEKDAYS, type Rule, type Weekday, type Window } from "./types.js";

/**
 * Per-rule time and state machine (bite 3). Pure: no timers, no I/O, no clock of its own.
 *
 * The caller owns time. It feeds `step({now, value})` whenever the rule's condition result changes or
 * when a previous `nextCheckAt` comes due, and it schedules its own timer from `nextCheckAt`.
 *
 * Input `value` is the condition result for this instant. `"unknown"` counts as false everywhere: it
 * resets pending `for` timers and never fires.
 *
 * Output: `fire` (run the `then` actions), `recover` (run the `else` actions), `reason` when a fire was
 * due but suppressed by a gate, and `nextCheckAt` (ms epoch of the next moment the caller should step
 * again without new input, or null).
 *
 * Gate order when a held condition is due to fire: window, cooldown, rate cap. A suppressed fire does
 * not consume the episode, so it fires as soon as its gate opens while the condition is still true.
 * `nextCheckAt` points at that moment (window opening, cooldown end).
 */

export const DEFAULT_RATE_CAP_PER_MINUTE = 6;
const RATE_WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;
/** Enough calendar days to reach the next occurrence of any non-empty weekday set. */
const WINDOW_SEARCH_DAYS = 8;

export type RuleInputValue = boolean | "unknown";

export interface RuleStepInput {
  now: number;
  value: RuleInputValue;
}

export interface RuleStepResult {
  fire: boolean;
  recover: boolean;
  /** Present when a due fire was suppressed: "window", "cooldown", "rate-cap" or "disabled". */
  reason?: string;
  nextCheckAt: number | null;
}

export interface RuleStateSnapshot {
  condition: boolean;
  pendingSince: number | null;
  lastFiredAt: number | null;
  cooldownRemainingMs: number;
  firedThisEpisode: boolean;
  tripped: boolean;
}

export interface RuleStateOptions {
  /** Max firings in any rolling 60 s. Exceeding it returns reason "rate-cap" and sets `tripped`. */
  rateCapPerMinute?: number;
}

interface CompiledWindow {
  days: ReadonlySet<Weekday>;
  tz: string;
  fromMinutes: number;
  toMinutes: number;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  const cached = formatters.get(tz);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    throw new Error(`rule-state: invalid timezone "${tz}"`);
  }
  formatters.set(tz, formatter);
  return formatter;
}

/** Wall-clock fields of an instant in a timezone. */
function localParts(epochMs: number, tz: string): LocalParts {
  const fields: Record<string, number> = {};
  for (const part of formatterFor(tz).formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") fields[part.type] = Number(part.value);
  }
  return {
    year: fields["year"] ?? 0,
    month: fields["month"] ?? 1,
    day: fields["day"] ?? 1,
    hour: (fields["hour"] ?? 0) % 24,
    minute: fields["minute"] ?? 0,
    second: fields["second"] ?? 0,
  };
}

/** UTC offset of a timezone at an instant, in ms (wall clock read as UTC minus the instant). */
function tzOffsetMs(epochMs: number, tz: string): number {
  const p = localParts(epochMs, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(epochMs / 1000) * 1000;
}

/** Converts a wall-clock time in a timezone to an instant. Two passes so DST offsets resolve correctly. */
function localToInstant(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}

/** Weekday of a calendar date. Pure date arithmetic, so it does not depend on any timezone. */
function weekdayOf(year: number, month: number, day: number): Weekday {
  const sundayBased = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return WEEKDAYS[(sundayBased + 6) % 7] as Weekday;
}

function parseClock(value: string, label: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error(`rule-state: ${label} must be HH:MM, got "${value}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function compileWindow(window: Window): CompiledWindow {
  const fromMinutes = parseClock(window.from, "window.from");
  const toMinutes = parseClock(window.to, "window.to");
  if (fromMinutes >= toMinutes) throw new Error("rule-state: window.from must be before window.to");
  formatterFor(window.tz); // throws on an invalid timezone
  return { days: new Set(window.days), tz: window.tz, fromMinutes, toMinutes };
}

function isWithinWindow(window: CompiledWindow, epochMs: number): boolean {
  const p = localParts(epochMs, window.tz);
  const minutes = p.hour * 60 + p.minute;
  return (
    window.days.has(weekdayOf(p.year, p.month, p.day)) &&
    minutes >= window.fromMinutes &&
    minutes < window.toMinutes
  );
}

/** First instant after `epochMs` at which the window opens, or null when no day is enabled. */
function nextWindowOpen(window: CompiledWindow, epochMs: number): number | null {
  const today = localParts(epochMs, window.tz);
  const base = Date.UTC(today.year, today.month - 1, today.day);
  const fromHour = Math.floor(window.fromMinutes / 60);
  const fromMinute = window.fromMinutes % 60;
  for (let offset = 0; offset <= WINDOW_SEARCH_DAYS; offset++) {
    const calendar = new Date(base + offset * DAY_MS);
    const year = calendar.getUTCFullYear();
    const month = calendar.getUTCMonth() + 1;
    const day = calendar.getUTCDate();
    if (!window.days.has(weekdayOf(year, month, day))) continue;
    const opens = localToInstant(year, month, day, fromHour, fromMinute, window.tz);
    if (opens > epochMs) return opens;
  }
  return null;
}

function durationMs(value: string, label: string): number {
  const ms = parseDuration(value);
  if (ms === null) throw new Error(`rule-state: invalid ${label} duration "${value}"`);
  return ms;
}

export class RuleStateMachine {
  private readonly rearm: Rule["rearm"];
  private readonly forMs: number;
  private readonly cooldownMs: number;
  private readonly debounceMs: number;
  private readonly window: CompiledWindow | null;
  private readonly rateCap: number;

  private enabled: boolean;
  private condition = false;
  private pendingSince: number | null = null;
  private lastFiredAt: number | null = null;
  private lastChangeAt: number | null = null;
  private episodeFired = false;
  private tripped = false;
  private fireTimes: number[] = [];
  private lastNow: number | null = null;

  constructor(rule: Rule, options: RuleStateOptions = {}) {
    this.rearm = rule.rearm;
    this.forMs = durationMs(rule.when.for ?? "0s", "when.for");
    this.cooldownMs = durationMs(rule.cooldown, "cooldown");
    this.debounceMs = durationMs(rule.debounce, "debounce");
    this.window = rule.window ? compileWindow(rule.window) : null;
    this.rateCap = options.rateCapPerMinute ?? DEFAULT_RATE_CAP_PER_MINUTE;
    this.enabled = rule.enabled;
  }

  step({ now, value }: RuleStepInput): RuleStepResult {
    this.lastNow = now;

    if (!this.enabled) {
      this.resetEpisode();
      return { fire: false, recover: false, reason: "disabled", nextCheckAt: null };
    }

    let recover = false;
    const wanted = value === true;
    const ignored = this.lastChangeAt !== null && now - this.lastChangeAt < this.debounceMs;
    if (wanted !== this.condition && !ignored) {
      this.lastChangeAt = now;
      this.condition = wanted;
      if (wanted) {
        this.pendingSince = now;
      } else {
        this.pendingSince = null;
        recover = this.episodeFired;
        this.episodeFired = false;
      }
    }

    const since = this.pendingSince;
    if (!this.condition || since === null) return { fire: false, recover, nextCheckAt: null };

    const dueAt = since + this.forMs;
    if (now < dueAt) return { fire: false, recover, nextCheckAt: dueAt };

    if (this.rearm === "on-false" && this.episodeFired) return { fire: false, recover, nextCheckAt: null };

    if (this.window && !isWithinWindow(this.window, now)) {
      return { fire: false, recover, reason: "window", nextCheckAt: nextWindowOpen(this.window, now) };
    }

    if (this.lastFiredAt !== null && now - this.lastFiredAt < this.cooldownMs) {
      return { fire: false, recover, reason: "cooldown", nextCheckAt: this.lastFiredAt + this.cooldownMs };
    }

    this.fireTimes = this.fireTimes.filter((t) => now - t < RATE_WINDOW_MS);
    if (this.fireTimes.length >= this.rateCap) {
      this.tripped = true;
      return { fire: false, recover, reason: "rate-cap", nextCheckAt: null };
    }

    this.episodeFired = true;
    this.lastFiredAt = now;
    this.fireTimes.push(now);
    const again = this.rearm === "every-cooldown" && this.cooldownMs > 0 ? now + this.cooldownMs : null;
    return { fire: true, recover, nextCheckAt: again };
  }

  /**
   * Enables or disables the rule. Either way the episode state is reset: pending `for` timers, the
   * current condition and the debounce anchor. Enabling clears `tripped`. Cooldown and rate history are
   * kept, so a rule that tripped stays rate-limited after a manual re-enable.
   */
  setEnabled(enabled: boolean, now: number): void {
    this.lastNow = now;
    this.enabled = enabled;
    this.resetEpisode();
    if (enabled) this.tripped = false;
  }

  getState(now: number = this.lastNow ?? 0): RuleStateSnapshot {
    const cooldownRemainingMs =
      this.lastFiredAt === null ? 0 : Math.max(0, this.lastFiredAt + this.cooldownMs - now);
    return {
      condition: this.condition,
      pendingSince: this.pendingSince,
      lastFiredAt: this.lastFiredAt,
      cooldownRemainingMs,
      firedThisEpisode: this.episodeFired,
      tripped: this.tripped,
    };
  }

  private resetEpisode(): void {
    this.condition = false;
    this.pendingSince = null;
    this.episodeFired = false;
    this.lastChangeAt = null;
  }
}
