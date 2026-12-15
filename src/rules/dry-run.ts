/**
 * Dry run of one rule (bite 7). Pure: it builds its own RuleStateMachine and its own event cache and never touches the
 * live engine. Nothing here sends, publishes, audits or changes state; actions are only described.
 *
 * Two input shapes:
 * - `{ event: {type, data}, now?, last?, world? }`: one sample event at `now` (default: the clock). `last` overrides
 *   entries of the latest-event cache, `world` replaces the WorldState snapshot.
 * - `{ replay: true, sinceMs?, world? }`: the buffered bus events in order, each at its buffered timestamp, through a
 *   fresh state machine. Pending `for` and cooldown timers fire at the times they would have, and timer steps are run
 *   between events. The buffer's start is the initial state (no earlier cooldown or episode). Only events from the last
 *   `sinceMs` are replayed when it is given. `world` is not buffered, so replay uses the current snapshot unless one
 *   is given. Transcript and translation payloads are metadata only, as in the buffer.
 */

import { type BufferedEvent, redactEventData } from "./event-buffer.js";
import { evaluate, type EvalEvent, type LastEvent, type LeafTrace, type TriState } from "./evaluate.js";
import { DEFAULT_RATE_CAP_PER_MINUTE, RuleStateMachine } from "./rule-state.js";
import { renderTemplate } from "./template.js";
import { type ActionGate, actionGate } from "./safety.js";
import { KNOWN_EVENT_TYPES, parseDuration, type Rule, type RuleAction } from "./types.js";

/** Upper bound on steps in one replay, so a pathological buffer cannot loop. Far above the buffer size. */
export const MAX_REPLAY_STEPS = 10_000;
const MAX_LAST_OVERRIDES = 50;
const MAX_SINCE_MS = 86_400_000;
const RULE_ACTOR_PREFIX = "rule:";

export interface DryRunEventInput {
  type: string;
  data?: unknown;
}

export interface DryRunEventRequest {
  event: DryRunEventInput;
  /** Epoch ms. Default: the engine clock. */
  now?: number | undefined;
  /** Overrides for the latest-event cache, by event type. `at` defaults to `now`. */
  last?: Record<string, { data?: unknown; at?: number | undefined }> | undefined;
  world?: unknown;
}

export interface DryRunReplayRequest {
  replay: true;
  sinceMs?: number | undefined;
  world?: unknown;
}

export type DryRunInput = DryRunEventRequest | DryRunReplayRequest;

export interface WouldRunItem {
  /** Which list the action is in: "then" runs on a firing, "else" on a recovery. */
  branch: "then" | "else";
  type: RuleAction["type"];
  /** Human-readable, with templates rendered. Nothing is sent or run. */
  summary: string;
  /** ISO time of the firing or recovery. */
  at: string;
  /**
   * For action and http steps only: whether the step would run now, and if not, why. "open" means it would run
   * (master switch on, rule live and armed). Nothing is executed by a dry run either way.
   */
  gate?: ActionGate | undefined;
}

export interface TimelineEntry {
  /** ISO time of the step. */
  at: string;
  /** The bus event type that caused the step, or "timer" for a pending `for`/cooldown/window recheck. */
  eventType: string;
  value: TriState;
  fire: boolean;
  recover: boolean;
  /** Set when a due fire was suppressed: "window", "cooldown", "rate-cap" or "disabled". */
  reason?: string;
}

export interface DryRunResult {
  ruleId: string;
  /** The rule's stored mode. A dry run never runs actions in either mode. */
  mode: Rule["mode"];
  input: "event" | "replay";
  /** Number of evaluation steps run (triggering events plus timer steps). */
  evaluated: number;
  /** Condition value at the last step, "unknown" when there were none. */
  result: TriState;
  /** Leaf values at the last step. */
  leaves: LeafTrace[];
  wouldFire: boolean;
  /** Reason the last step did not fire, or why the event was not evaluated. */
  suppressed?: string;
  /** Actions that would run: then on firings, else on recoveries. */
  wouldRun: WouldRunItem[];
  timeline: TimelineEntry[];
  /** ISO time of the next pending timer step, or null. */
  nextCheckAt: string | null;
  /** Set when a replay hit MAX_REPLAY_STEPS. */
  truncated?: boolean;
}

export interface RunDryRunArgs {
  rule: Rule;
  /** Whether the rule is enabled now (runtime value for a saved rule). */
  enabled: boolean;
  /** Latest event per type, as the live engine holds it (copied; never mutated here). */
  cache: ReadonlyMap<string, LastEvent>;
  /** WorldState snapshot used for `world.*` fields. */
  world: unknown;
  /** Current engine clock, epoch ms. */
  now: number;
  /** Buffered events, oldest first. Used for replay only. */
  buffer: readonly BufferedEvent[];
  rateCapPerMinute?: number | undefined;
  /** Master switch (PIGATEWAY_RULES_ACT). Only changes the `gate` shown on action and http steps. */
  actionsEnabled?: boolean | undefined;
}

export type ParsedDryRunInput = { ok: true; input: DryRunInput } | { ok: false; message: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function timeArg(value: unknown, label: string): number | string {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return Date.parse(value);
  return `${label} must be an epoch ms number or an ISO time`;
}

/** Checks the body of a dry-run request. The caller removes any other keys it owns (such as `rule`) first. */
export function parseDryRunInput(body: unknown): ParsedDryRunInput {
  if (!isObject(body)) return { ok: false, message: "body must be a JSON object" };

  if (body["replay"] !== undefined) {
    if (body["replay"] !== true) return { ok: false, message: "replay must be true" };
    const extra = Object.keys(body).filter((key) => !["replay", "sinceMs", "world"].includes(key));
    if (extra.length > 0) return { ok: false, message: `replay takes sinceMs and world only; unknown key "${extra[0]}"` };
    const sinceMs = body["sinceMs"];
    if (sinceMs !== undefined && (!Number.isInteger(sinceMs) || (sinceMs as number) < 0 || (sinceMs as number) > MAX_SINCE_MS)) {
      return { ok: false, message: `sinceMs must be a whole number of ms from 0 to ${MAX_SINCE_MS}` };
    }
    return {
      ok: true,
      input: {
        replay: true,
        ...(sinceMs !== undefined ? { sinceMs: sinceMs as number } : {}),
        ...("world" in body ? { world: body["world"] } : {}),
      },
    };
  }

  const extra = Object.keys(body).filter((key) => !["event", "now", "last", "world"].includes(key));
  if (extra.length > 0) return { ok: false, message: `unknown key "${extra[0]}"; expected event (or replay)` };

  const event = body["event"];
  if (!isObject(event)) return { ok: false, message: 'give either "event" {type, data} or "replay": true' };
  const extraEvent = Object.keys(event).filter((key) => !["type", "data"].includes(key));
  if (extraEvent.length > 0) return { ok: false, message: `event: unknown key "${extraEvent[0]}"` };
  const type = event["type"];
  if (typeof type !== "string" || !(KNOWN_EVENT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, message: `event.type: must be a known bus event type` };
  }

  const request: DryRunEventRequest = { event: { type, ...("data" in event ? { data: event["data"] } : {}) } };

  if (body["now"] !== undefined) {
    const now = timeArg(body["now"], "now");
    if (typeof now === "string") return { ok: false, message: now };
    request.now = now;
  }

  if (body["last"] !== undefined) {
    const last = body["last"];
    if (!isObject(last)) return { ok: false, message: "last must be an object keyed by event type" };
    const keys = Object.keys(last);
    if (keys.length > MAX_LAST_OVERRIDES) return { ok: false, message: `last: at most ${MAX_LAST_OVERRIDES} overrides` };
    const out: Record<string, { data?: unknown; at?: number }> = {};
    for (const key of keys) {
      if (!(KNOWN_EVENT_TYPES as readonly string[]).includes(key)) return { ok: false, message: `last.${key}: unknown event type` };
      const entry = last[key];
      if (!isObject(entry)) return { ok: false, message: `last.${key}: must be {data, at?}` };
      const override: { data?: unknown; at?: number } = { ...("data" in entry ? { data: entry["data"] } : {}) };
      if (entry["at"] !== undefined) {
        const at = timeArg(entry["at"], `last.${key}.at`);
        if (typeof at === "string") return { ok: false, message: at };
        override.at = at;
      }
      out[key] = override;
    }
    request.last = out;
  }

  if ("world" in body) request.world = body["world"];
  return { ok: true, input: request };
}

/** One action as a line for the trace. Nothing runs; templates are rendered with the step time. */
function describeAction(action: RuleAction, rule: Rule, at: number): string {
  const time = new Date(at).toISOString();
  switch (action.type) {
    case "notify":
      return `notify ${action.contact}: ${renderTemplate(action.subject, { time, rule: rule.name })} | ${renderTemplate(action.body, { time, rule: rule.name })}`;
    case "emit":
      return action.data === undefined ? "emit rule event" : `emit rule event ${JSON.stringify(action.data)}`;
    case "rule":
      return `${action.enabled ? "enable" : "disable"} rule ${action.ruleId}${action.for ? ` for ${action.for}` : ""}`;
    case "action":
      return `run action ${action.id}${action.params ? ` ${JSON.stringify(action.params)}` : ""}`;
    case "http":
      return `${action.method} ${action.target} ${action.path}`;
  }
}

function branchItems(rule: Rule, branch: "then" | "else", at: number, masterSwitchOn: boolean): WouldRunItem[] {
  const actions = branch === "then" ? rule.then : rule.else;
  return actions.map((action) => {
    const item: WouldRunItem = {
      branch,
      type: action.type,
      summary: describeAction(action, rule, at),
      at: new Date(at).toISOString(),
    };
    if (action.type === "action" || action.type === "http") item.gate = actionGate(rule, masterSwitchOn);
    return item;
  });
}

/** Loop guard: an event carrying this rule's own actor tag is never a trigger for it (as in the live engine). */
function isOwnEvent(rule: Rule, data: unknown): boolean {
  if (!isObject(data)) return false;
  return data["actor"] === `${RULE_ACTOR_PREFIX}${rule.id}`;
}

interface Step {
  at: number;
  eventType: string;
  value: TriState;
  fire: boolean;
  recover: boolean;
  reason: string | undefined;
  leaves: LeafTrace[];
  nextCheckAt: number | null;
}

class Simulation {
  readonly machine: RuleStateMachine;
  readonly cache: Map<string, LastEvent>;
  readonly steps: Step[] = [];
  nextCheck: number | null = null;
  truncated = false;
  private readonly staleAfterMs: number | undefined;

  constructor(
    private readonly rule: Rule,
    enabled: boolean,
    cache: Map<string, LastEvent>,
    private readonly world: unknown,
    private readonly rateCap: number,
    now: number,
  ) {
    this.machine = new RuleStateMachine(rule, { rateCapPerMinute: rateCap });
    this.machine.setEnabled(enabled, now);
    this.cache = cache;
    this.staleAfterMs = rule.staleAfter === undefined ? undefined : (parseDuration(rule.staleAfter) ?? undefined);
  }

  /** Evaluates the condition without stepping the state machine. */
  trace(now: number, trigger: EvalEvent | undefined): ReturnType<typeof evaluate> {
    return evaluate(this.rule.when, { event: trigger, last: this.cache, world: this.world, now, staleAfterMs: this.staleAfterMs });
  }

  /** Evaluates and steps the state machine: a real evaluation step. */
  step(now: number, trigger: EvalEvent | undefined, eventType: string): Step {
    const result = this.trace(now, trigger);
    const outcome = this.machine.step({ now, value: result.value });
    this.nextCheck = outcome.nextCheckAt;
    const entry: Step = {
      at: now,
      eventType,
      value: result.value,
      fire: outcome.fire,
      recover: outcome.recover,
      reason: outcome.reason,
      leaves: result.leaves,
      nextCheckAt: outcome.nextCheckAt,
    };
    this.steps.push(entry);
    return entry;
  }

  /** Runs pending timer steps due at or before `until`, in order. */
  drainTimers(until: number): void {
    while (this.nextCheck !== null && this.nextCheck <= until) {
      if (this.steps.length >= MAX_REPLAY_STEPS) {
        this.truncated = true;
        this.nextCheck = null;
        return;
      }
      this.step(this.nextCheck, undefined, "timer");
    }
  }

  triggers(type: string): boolean {
    return this.rule.trigger.events.includes(type);
  }
}

function toTimeline(steps: readonly Step[]): TimelineEntry[] {
  return steps.map((s) => ({
    at: new Date(s.at).toISOString(),
    eventType: s.eventType,
    value: s.value,
    fire: s.fire,
    recover: s.recover,
    ...(s.reason !== undefined ? { reason: s.reason } : {}),
  }));
}

function wouldRunOf(rule: Rule, steps: readonly Step[], masterSwitchOn: boolean): WouldRunItem[] {
  const items: WouldRunItem[] = [];
  for (const s of steps) {
    if (s.fire) items.push(...branchItems(rule, "then", s.at, masterSwitchOn));
    if (s.recover) items.push(...branchItems(rule, "else", s.at, masterSwitchOn));
  }
  return items;
}

/** Runs the dry run described by `input`. Pure apart from reading the arguments. */
export function runDryRun(args: RunDryRunArgs, input: DryRunInput): DryRunResult {
  const { rule, enabled, world, now, buffer } = args;
  const masterSwitchOn = args.actionsEnabled === true;
  const rateCap = args.rateCapPerMinute ?? DEFAULT_RATE_CAP_PER_MINUTE;

  if ("replay" in input) {
    const sinceMs = input.sinceMs;
    const events = sinceMs === undefined ? buffer : buffer.filter((e) => e.at >= now - sinceMs);
    const cache = new Map<string, LastEvent>();
    const sim = new Simulation(rule, enabled, cache, input.world !== undefined ? input.world : world, rateCap, now);
    for (const event of events) {
      sim.drainTimers(event.at);
      cache.set(event.type, { data: event.data, at: event.at });
      if (!sim.triggers(event.type) || isOwnEvent(rule, event.data)) continue;
      sim.step(event.at, { type: event.type, data: event.data, at: event.at }, event.type);
    }
    sim.drainTimers(now);
    return finish(rule, "replay", sim, undefined, masterSwitchOn);
  }

  // Single sample event. The base is the live cache (copied, redacted), then overrides, then the sample itself.
  const cache = new Map<string, LastEvent>();
  for (const [type, last] of args.cache) cache.set(type, { data: redactEventData(type, last.data), at: last.at });
  const at = input.now ?? now;
  for (const [type, override] of Object.entries(input.last ?? {})) {
    cache.set(type, { data: redactEventData(type, override.data), at: override.at ?? at });
  }
  const { type, data } = input.event;
  const sample = { type, data: redactEventData(type, data), at };
  cache.set(type, { data: sample.data, at });

  const sim = new Simulation(rule, enabled, cache, input.world !== undefined ? input.world : world, rateCap, at);
  if (sim.triggers(type) && !isOwnEvent(rule, sample.data)) {
    sim.step(at, { type, data: sample.data, at }, type);
    return finish(rule, "event", sim, undefined, masterSwitchOn);
  }
  // Not evaluated by the rule: show the leaves anyway, without touching the state machine.
  const trace = sim.trace(at, { type, data: sample.data, at });
  const reason = isOwnEvent(rule, sample.data) ? "own-event" : "not-triggered";
  return finish(rule, "event", sim, { value: trace.value, leaves: trace.leaves, reason }, masterSwitchOn);
}

function finish(
  rule: Rule,
  input: "event" | "replay",
  sim: Simulation,
  untriggered: { value: TriState; leaves: LeafTrace[]; reason: string } | undefined,
  masterSwitchOn: boolean,
): DryRunResult {
  const last = sim.steps[sim.steps.length - 1];
  const result: TriState = untriggered ? untriggered.value : last ? last.value : "unknown";
  const leaves = untriggered ? untriggered.leaves : last ? last.leaves : [];
  const suppressed = untriggered ? untriggered.reason : last?.reason;
  const out: DryRunResult = {
    ruleId: rule.id,
    mode: rule.mode,
    input,
    evaluated: sim.steps.length,
    result,
    leaves,
    wouldFire: sim.steps.some((s) => s.fire),
    wouldRun: wouldRunOf(rule, sim.steps, masterSwitchOn),
    timeline: toTimeline(sim.steps),
    nextCheckAt: sim.nextCheck === null ? null : new Date(sim.nextCheck).toISOString(),
  };
  if (suppressed !== undefined) out.suppressed = suppressed;
  if (sim.truncated) out.truncated = true;
  return out;
}
