import type { GatewayEvent } from "../events.js";

/** Rule events are published by the rules engine itself (bite 4); listed now so triggers can name them. */
export const KNOWN_EVENT_TYPES = [
  "sound.music",
  "sound.tag",
  "camera",
  "freed",
  "atem",
  "matrix",
  "encoder",
  "youtube",
  "pivoice",
  "pisound",
  "pivoice-activity",
  "transcript",
  "translation",
  "ecosystem",
  "action",
  "rundown",
  "spatial",
  "spatial-zone",
  "perception",
  "screen-tracking",
  "world-state",
  "ready",
  "rule",
] as const;

export type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];

// Compile-time guards: every GatewayEvent type must be known, and every known type must be a GatewayEvent type
// (except "rule", which is added with the engine). Adding an event type to events.ts breaks the build until listed here.
type MissingFromKnown = Exclude<GatewayEvent["type"], KnownEventType>;
type UnknownToGateway = Exclude<KnownEventType, GatewayEvent["type"] | "rule">;
export const knownEventTypesComplete: [MissingFromKnown] extends [never] ? true : never = true;
export const knownEventTypesExact: [UnknownToGateway] extends [never] ? true : never = true;

export const CONDITION_OPS = [
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
  "exists",
  "matches",
] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const ACTION_TYPES = ["notify", "emit", "rule", "action", "http"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const RULE_MODES = ["live", "dry"] as const;
export type RuleMode = (typeof RULE_MODES)[number];

export const REARM_POLICIES = ["on-false", "every-cooldown"] as const;
export type RearmPolicy = (typeof REARM_POLICIES)[number];

export const DEFAULT_TIMEZONE = "Europe/Helsinki";

/**
 * Duration string: a whole number followed by s, m or h, e.g. "20s", "10m", "2h".
 * parseDuration returns milliseconds, or null when the string is not a valid duration.
 */
export const DURATION_PATTERN = /^(\d{1,6})(s|m|h)$/;

export function parseDuration(input: string): number | null {
  const match = DURATION_PATTERN.exec(input);
  if (!match) return null;
  const [, digits = "", unit = ""] = match;
  const factor = unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  return Number(digits) * factor;
}

export type LeafValue = string | number | boolean | null;

/** Leaf: compares one field path (e.g. "youtube.state", "last.pisound.x", "world.rundown.phase") to a value. */
export interface Leaf {
  field: string;
  op: ConditionOp;
  value?: LeafValue | LeafValue[] | undefined;
}

export interface AllNode {
  all: Condition[];
}

export interface AnyNode {
  any: Condition[];
}

export interface NotNode {
  not: Condition;
}

/** Tree of all / any / not over leaves. No expressions, no code. */
export type Condition = AllNode | AnyNode | NotNode | Leaf;

/** The `when` block: the condition tree plus an optional `for` (must stay true this long before the rule fires). */
export type WhenClause = Condition & { for?: string | undefined };

export interface Window {
  days: Weekday[];
  /** Local start time, HH:MM (24h). */
  from: string;
  /** Local end time, HH:MM (24h), after `from`. */
  to: string;
  /** IANA timezone; defaults to Europe/Helsinki. */
  tz: string;
}

export interface NotifyAction {
  type: "notify";
  contact: string;
  subject: string;
  body: string;
}

export interface EmitAction {
  type: "emit";
  data?: Record<string, unknown> | undefined;
}

/** Enable or disable another rule (optionally temporarily with `for`). */
export interface RuleToggleAction {
  type: "rule";
  ruleId: string;
  enabled: boolean;
  for?: string | undefined;
}

/** Run an ActionRegistry action by id. */
export interface RegistryAction {
  type: "action";
  id: string;
  params?: Record<string, unknown> | undefined;
}

/** Call a named Pi service target from PIGATEWAY_RULES_HTTP_TARGETS. Never a free URL. */
export interface HttpAction {
  type: "http";
  target: string;
  method: HttpMethod;
  path: string;
  body?: Record<string, unknown> | undefined;
}

export type RuleAction = NotifyAction | EmitAction | RuleToggleAction | RegistryAction | HttpAction;

export interface RuleTrigger {
  events: string[];
}

/** A fully-defaulted rule, as returned by validateRule. */
export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  mode: RuleMode;
  armed: boolean;
  tags: string[];
  trigger: RuleTrigger;
  when: WhenClause;
  window?: Window | undefined;
  /** Minimum gap between firings. Default "0s". */
  cooldown: string;
  /** Ignore event bursts shorter than this. Default "0s". */
  debounce: string;
  rearm: RearmPolicy;
  /** A leaf whose source event is older than this counts as unknown (evaluates false). */
  staleAfter?: string | undefined;
  then: RuleAction[];
  else: RuleAction[];
}
