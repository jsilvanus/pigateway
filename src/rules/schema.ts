import { safetyIssues } from "./safety.js";
import {
  ACTION_TYPES,
  CONDITION_OPS,
  DEFAULT_TIMEZONE,
  HTTP_METHODS,
  KNOWN_EVENT_TYPES,
  REARM_POLICIES,
  RULE_MODES,
  WEEKDAYS,
  parseDuration,
  type ActionType,
  type Condition,
  type ConditionOp,
  type HttpMethod,
  type KnownEventType,
  type Leaf,
  type LeafValue,
  type RearmPolicy,
  type Rule,
  type RuleAction,
  type RuleMode,
  type RuleTrigger,
  type Weekday,
  type Window,
  type WhenClause,
} from "./types.js";

export const RULE_LIMITS = {
  nameMaxLength: 120,
  maxDepth: 8,
  maxLeaves: 50,
  maxRegexLength: 200,
  maxFieldLength: 200,
  maxInValues: 100,
  maxActionsPerList: 20,
  maxTriggerEvents: 20,
  maxTags: 20,
  maxHttpPathLength: 200,
} as const;

export type ValidationResult = { ok: true; rule: Rule } | { ok: false; errors: string[] };

/** A rule's http path: absolute, bounded, no scheme, no "..", no backslash, no whitespace. Used at save and run time. */
export function isSafeHttpPath(urlPath: string): boolean {
  return (
    urlPath.length > 0 &&
    urlPath.length <= RULE_LIMITS.maxHttpPathLength &&
    urlPath.startsWith("/") &&
    !urlPath.startsWith("//") &&
    !urlPath.includes("://") &&
    !urlPath.includes("..") &&
    !urlPath.includes("\\") &&
    !/\s/.test(urlPath)
  );
}

const ID_PATTERN = /^[a-z0-9-]{1,64}$/;
const TAG_PATTERN = /^[a-z0-9-]{1,32}$/;
const FIELD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const ACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_DURATION = "0s";

const RULE_KEYS = [
  "id",
  "name",
  "enabled",
  "mode",
  "armed",
  "tags",
  "trigger",
  "when",
  "window",
  "cooldown",
  "debounce",
  "rearm",
  "staleAfter",
  "then",
  "else",
];

interface Ctx {
  errors: string[];
  /** Id of the rule being validated, used to forbid self-toggling. */
  ownId: string | undefined;
  leaves: number;
}

type Obj = Record<string, unknown>;

function oneOf<T extends string>(allowed: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

function isScalar(v: unknown): v is LeafValue {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

function isKnownEventType(v: string): v is KnownEventType {
  return (KNOWN_EVENT_TYPES as readonly string[]).includes(v);
}

function isValidTimezone(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

function requireObject(v: unknown, where: string, ctx: Ctx): Obj | undefined {
  if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Obj;
  ctx.errors.push(`${where}: must be an object`);
  return undefined;
}

function checkKeys(obj: Obj, allowed: readonly string[], where: string, ctx: Ctx): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) ctx.errors.push(`${where}: unknown key "${key}"`);
  }
}

function readId(v: unknown, where: string, ctx: Ctx): string {
  if (typeof v === "string" && ID_PATTERN.test(v)) return v;
  ctx.errors.push(`${where}: must be 1-64 characters of a-z, 0-9 or "-"`);
  return "";
}

function readText(v: unknown, where: string, min: number, max: number, ctx: Ctx): string {
  if (typeof v === "string" && v.length >= min && v.length <= max) return v;
  ctx.errors.push(`${where}: must be a string of ${min}-${max} characters`);
  return "";
}

function readBoolean(v: unknown, where: string, fallback: boolean, ctx: Ctx): boolean {
  if (v === undefined) return fallback;
  if (typeof v === "boolean") return v;
  ctx.errors.push(`${where}: must be true or false`);
  return fallback;
}

function readEnum<T extends string>(
  v: unknown,
  where: string,
  allowed: readonly T[],
  fallback: T,
  ctx: Ctx,
): T {
  if (v === undefined) return fallback;
  if (oneOf(allowed, v)) return v;
  ctx.errors.push(`${where}: must be one of ${allowed.join(", ")}`);
  return fallback;
}

function readDuration(v: unknown, where: string, ctx: Ctx): string {
  if (typeof v === "string" && parseDuration(v) !== null) return v;
  ctx.errors.push(`${where}: must be a duration such as "20s", "10m" or "2h"`);
  return DEFAULT_DURATION;
}

function readTime(v: unknown, where: string, ctx: Ctx): string {
  if (typeof v === "string" && TIME_PATTERN.test(v)) return v;
  ctx.errors.push(`${where}: must be a 24h time HH:MM`);
  return "00:00";
}

function readTags(v: unknown, ctx: Ctx): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > RULE_LIMITS.maxTags) {
    ctx.errors.push(`tags: must be a list of up to ${RULE_LIMITS.maxTags} tags`);
    return [];
  }
  const bad = v.filter((t) => typeof t !== "string" || !TAG_PATTERN.test(t));
  if (bad.length > 0) {
    ctx.errors.push(`tags: each tag must be 1-32 characters of a-z, 0-9 or "-"`);
    return [];
  }
  return v;
}

function readTrigger(v: unknown, where: string, ctx: Ctx): RuleTrigger {
  const obj = requireObject(v, where, ctx);
  if (!obj) return { events: [] };
  checkKeys(obj, ["events"], where, ctx);
  const events = obj["events"];
  if (!Array.isArray(events) || events.length === 0 || events.length > RULE_LIMITS.maxTriggerEvents) {
    ctx.errors.push(`${where}.events: must be a non-empty list of up to ${RULE_LIMITS.maxTriggerEvents} event types`);
    return { events: [] };
  }
  const out: string[] = [];
  events.forEach((e: unknown, i) => {
    if (typeof e === "string" && isKnownEventType(e)) {
      out.push(e);
    } else {
      ctx.errors.push(`${where}.events[${i}]: unknown event type ${JSON.stringify(e)}`);
    }
  });
  if (new Set(out).size !== out.length) ctx.errors.push(`${where}.events: duplicate event type`);
  return { events: out };
}

function readWindow(v: unknown, where: string, ctx: Ctx): Window {
  const fallback: Window = { days: [], from: "00:00", to: "00:01", tz: DEFAULT_TIMEZONE };
  const obj = requireObject(v, where, ctx);
  if (!obj) return fallback;
  checkKeys(obj, ["days", "from", "to", "tz"], where, ctx);

  const rawDays = obj["days"];
  let days: Weekday[] = [];
  if (
    Array.isArray(rawDays) &&
    rawDays.length > 0 &&
    rawDays.every((d) => oneOf(WEEKDAYS, d)) &&
    new Set(rawDays).size === rawDays.length
  ) {
    days = rawDays;
  } else {
    ctx.errors.push(`${where}.days: must be a non-empty list of unique days from ${WEEKDAYS.join(", ")}`);
  }

  const from = readTime(obj["from"], `${where}.from`, ctx);
  const to = readTime(obj["to"], `${where}.to`, ctx);
  if (from >= to) ctx.errors.push(`${where}: "from" must be earlier than "to" (windows do not wrap midnight)`);

  let tz = DEFAULT_TIMEZONE;
  if (obj["tz"] !== undefined) {
    if (isValidTimezone(obj["tz"])) tz = obj["tz"];
    else ctx.errors.push(`${where}.tz: must be a valid IANA timezone such as "Europe/Helsinki"`);
  }
  return { days, from, to, tz };
}

function checkValueForOp(
  op: ConditionOp,
  value: unknown,
  where: string,
  ctx: Ctx,
): LeafValue | LeafValue[] | undefined {
  switch (op) {
    case "in": {
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= RULE_LIMITS.maxInValues &&
        value.every(isScalar)
      ) {
        return value;
      }
      ctx.errors.push(`${where}: "in" needs a non-empty array of up to ${RULE_LIMITS.maxInValues} scalar values`);
      return undefined;
    }
    case "matches": {
      if (typeof value !== "string") {
        ctx.errors.push(`${where}: "matches" needs a regex string`);
        return undefined;
      }
      if (value.length > RULE_LIMITS.maxRegexLength) {
        ctx.errors.push(`${where}: regex is longer than ${RULE_LIMITS.maxRegexLength} characters`);
        return undefined;
      }
      try {
        new RegExp(value);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        ctx.errors.push(`${where}: invalid regex (${reason})`);
        return undefined;
      }
      return value;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) return value;
      ctx.errors.push(`${where}: "${op}" needs a number or a string`);
      return undefined;
    }
    default: {
      if (isScalar(value)) return value;
      ctx.errors.push(`${where}: "${op}" needs a string, number, boolean or null`);
      return undefined;
    }
  }
}

function readLeaf(obj: Obj, where: string, ctx: Ctx): Leaf | undefined {
  checkKeys(obj, ["field", "op", "value"], where, ctx);
  ctx.leaves += 1;
  if (ctx.leaves === RULE_LIMITS.maxLeaves + 1) {
    ctx.errors.push(`condition has more than ${RULE_LIMITS.maxLeaves} leaves`);
  }

  const field = obj["field"];
  if (
    typeof field !== "string" ||
    field.length === 0 ||
    field.length > RULE_LIMITS.maxFieldLength ||
    !FIELD_PATTERN.test(field)
  ) {
    ctx.errors.push(`${where}.field: must be a dotted field path such as "youtube.state"`);
    return undefined;
  }
  const op = obj["op"];
  if (!oneOf(CONDITION_OPS, op)) {
    ctx.errors.push(`${where}.op: must be one of ${CONDITION_OPS.join(", ")}`);
    return undefined;
  }
  if (op === "exists") {
    if ("value" in obj) {
      ctx.errors.push(`${where}.value: "exists" takes no value`);
      return undefined;
    }
    return { field, op };
  }
  if (!("value" in obj)) {
    ctx.errors.push(`${where}.value: required for op "${op}"`);
    return undefined;
  }
  const value = checkValueForOp(op, obj["value"], `${where}.value`, ctx);
  if (value === undefined) return undefined;
  return { field, op, value };
}

/** depth 1 is the root of `when`; leaves count toward the node depth. */
function readCondition(v: unknown, where: string, depth: number, ctx: Ctx): Condition | undefined {
  if (depth > RULE_LIMITS.maxDepth) {
    ctx.errors.push(`${where}: condition nested deeper than ${RULE_LIMITS.maxDepth} levels`);
    return undefined;
  }
  const obj = requireObject(v, where, ctx);
  if (!obj) return undefined;

  if ("all" in obj || "any" in obj) {
    const key = "all" in obj ? "all" : "any";
    checkKeys(obj, [key], where, ctx);
    const list = obj[key];
    if (!Array.isArray(list) || list.length === 0) {
      ctx.errors.push(`${where}.${key}: must be a non-empty array of conditions`);
      return undefined;
    }
    const children: Condition[] = [];
    list.forEach((child: unknown, i) => {
      const node = readCondition(child, `${where}.${key}[${i}]`, depth + 1, ctx);
      if (node) children.push(node);
    });
    if (children.length !== list.length) return undefined;
    return key === "all" ? { all: children } : { any: children };
  }

  if ("not" in obj) {
    checkKeys(obj, ["not"], where, ctx);
    const child = readCondition(obj["not"], `${where}.not`, depth + 1, ctx);
    return child ? { not: child } : undefined;
  }

  return readLeaf(obj, where, ctx);
}

function readWhen(v: unknown, where: string, ctx: Ctx): WhenClause {
  const placeholder: WhenClause = { all: [] };
  const obj = requireObject(v, where, ctx);
  if (!obj) return placeholder;
  const { for: forRaw, ...tree } = obj;
  const condition = readCondition(tree, where, 1, ctx);
  const duration = forRaw === undefined ? undefined : readDuration(forRaw, `${where}.for`, ctx);
  if (!condition) return placeholder;
  return duration === undefined ? condition : { ...condition, for: duration };
}

function readOptionalObject(v: unknown, where: string, ctx: Ctx): Obj | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Obj;
  ctx.errors.push(`${where}: must be an object`);
  return undefined;
}

function readNotify(obj: Obj, where: string, ctx: Ctx): RuleAction {
  checkKeys(obj, ["type", "contact", "subject", "body"], where, ctx);
  return {
    type: "notify",
    contact: readId(obj["contact"], `${where}.contact`, ctx),
    subject: readText(obj["subject"], `${where}.subject`, 1, 200, ctx),
    body: readText(obj["body"], `${where}.body`, 1, 1000, ctx),
  };
}

function readEmit(obj: Obj, where: string, ctx: Ctx): RuleAction {
  checkKeys(obj, ["type", "data"], where, ctx);
  return { type: "emit", data: readOptionalObject(obj["data"], `${where}.data`, ctx) };
}

function readRuleToggle(obj: Obj, where: string, ctx: Ctx): RuleAction {
  checkKeys(obj, ["type", "ruleId", "enabled", "for"], where, ctx);
  const ruleId = readId(obj["ruleId"], `${where}.ruleId`, ctx);
  if (ruleId !== "" && ruleId === ctx.ownId) {
    ctx.errors.push(`${where}.ruleId: a rule may not enable or disable itself`);
  }
  const enabled = obj["enabled"];
  if (typeof enabled !== "boolean") ctx.errors.push(`${where}.enabled: must be true or false`);
  const forRaw = obj["for"];
  return {
    type: "rule",
    ruleId,
    enabled: typeof enabled === "boolean" ? enabled : false,
    for: forRaw === undefined ? undefined : readDuration(forRaw, `${where}.for`, ctx),
  };
}

function readRegistryAction(obj: Obj, where: string, ctx: Ctx): RuleAction {
  checkKeys(obj, ["type", "id", "params"], where, ctx);
  const id = obj["id"];
  if (typeof id !== "string" || !ACTION_ID_PATTERN.test(id)) {
    ctx.errors.push(`${where}.id: must be an action id such as "atem.cut"`);
  }
  return {
    type: "action",
    id: typeof id === "string" ? id : "",
    params: readOptionalObject(obj["params"], `${where}.params`, ctx),
  };
}

function readHttp(obj: Obj, where: string, ctx: Ctx): RuleAction {
  checkKeys(obj, ["type", "target", "method", "path", "body"], where, ctx);
  const target = readId(obj["target"], `${where}.target`, ctx);
  const rawMethod = obj["method"];
  let method: HttpMethod = "GET";
  if (rawMethod !== undefined) {
    if (oneOf(HTTP_METHODS, rawMethod)) method = rawMethod;
    else ctx.errors.push(`${where}.method: must be one of ${HTTP_METHODS.join(", ")}`);
  }
  const urlPath = obj["path"];
  const pathOk = typeof urlPath === "string" && isSafeHttpPath(urlPath);
  if (!pathOk) {
    ctx.errors.push(`${where}.path: must start with "/" and must not contain "://", "..", "\\\\" or whitespace`);
  }
  return {
    type: "http",
    target,
    method,
    path: typeof urlPath === "string" ? urlPath : "",
    body: readOptionalObject(obj["body"], `${where}.body`, ctx),
  };
}

function readAction(v: unknown, where: string, ctx: Ctx): RuleAction | undefined {
  const obj = requireObject(v, where, ctx);
  if (!obj) return undefined;
  const type = obj["type"];
  if (!oneOf(ACTION_TYPES, type)) {
    ctx.errors.push(
      `${where}.type: unknown action type ${JSON.stringify(type)} (allowed: ${ACTION_TYPES.join(", ")})`,
    );
    return undefined;
  }
  const action = buildAction(type, obj, where, ctx);
  for (const issue of safetyIssues(action)) ctx.errors.push(`${where}: ${issue}`);
  return action;
}

function buildAction(type: ActionType, obj: Obj, where: string, ctx: Ctx): RuleAction {
  switch (type) {
    case "notify":
      return readNotify(obj, where, ctx);
    case "emit":
      return readEmit(obj, where, ctx);
    case "rule":
      return readRuleToggle(obj, where, ctx);
    case "action":
      return readRegistryAction(obj, where, ctx);
    case "http":
      return readHttp(obj, where, ctx);
  }
}

function readActions(v: unknown, where: string, ctx: Ctx): RuleAction[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > RULE_LIMITS.maxActionsPerList) {
    ctx.errors.push(`${where}: must be a list of up to ${RULE_LIMITS.maxActionsPerList} actions`);
    return [];
  }
  const out: RuleAction[] = [];
  v.forEach((item: unknown, i) => {
    const action = readAction(item, `${where}[${i}]`, ctx);
    if (action) out.push(action);
  });
  return out;
}

/**
 * Validates a rule document and fills in defaults. Pure: no I/O, no runtime wiring.
 * Returns every error found (not just the first), each prefixed with its JSON path.
 */
export function validateRule(input: unknown): ValidationResult {
  const ctx: Ctx = { errors: [], ownId: undefined, leaves: 0 };
  const obj = requireObject(input, "rule", ctx);
  if (!obj) return { ok: false, errors: ctx.errors };

  checkKeys(obj, RULE_KEYS, "rule", ctx);
  const id = readId(obj["id"], "id", ctx);
  ctx.ownId = id;
  const name = obj["name"] === undefined ? id : readText(obj["name"], "name", 1, RULE_LIMITS.nameMaxLength, ctx);
  const enabled = readBoolean(obj["enabled"], "enabled", true, ctx);
  const mode: RuleMode = readEnum(obj["mode"], "mode", RULE_MODES, "dry", ctx);
  const armed = readBoolean(obj["armed"], "armed", false, ctx);
  const tags = readTags(obj["tags"], ctx);
  const trigger = readTrigger(obj["trigger"], "trigger", ctx);
  const when = readWhen(obj["when"], "when", ctx);
  const window = obj["window"] === undefined ? undefined : readWindow(obj["window"], "window", ctx);
  const cooldown = obj["cooldown"] === undefined ? DEFAULT_DURATION : readDuration(obj["cooldown"], "cooldown", ctx);
  const debounce = obj["debounce"] === undefined ? DEFAULT_DURATION : readDuration(obj["debounce"], "debounce", ctx);
  const rearm: RearmPolicy = readEnum(obj["rearm"], "rearm", REARM_POLICIES, "on-false", ctx);
  const staleAfter = obj["staleAfter"] === undefined ? undefined : readDuration(obj["staleAfter"], "staleAfter", ctx);
  const then = readActions(obj["then"], "then", ctx);
  const thenRaw = obj["then"];
  if (thenRaw === undefined || (Array.isArray(thenRaw) && thenRaw.length === 0)) {
    ctx.errors.push("then: at least one action is required");
  }
  const otherwise = readActions(obj["else"], "else", ctx);

  if (ctx.errors.length > 0) return { ok: false, errors: ctx.errors };

  const rule: Rule = {
    id,
    name,
    enabled,
    mode,
    armed,
    tags,
    trigger,
    when,
    cooldown,
    debounce,
    rearm,
    then,
    else: otherwise,
  };
  if (window) rule.window = window;
  if (staleAfter !== undefined) rule.staleAfter = staleAfter;
  return { ok: true, rule };
}
