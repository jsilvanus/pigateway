import { KNOWN_EVENT_TYPES, type Condition, type ConditionOp, type LeafValue } from "./types.js";

/**
 * Pure condition evaluator for event rules (bite 2). No I/O, no clock of its own, no eval.
 *
 * Three-valued logic: a leaf is true, false, or "unknown" (its source is missing or stale).
 * Every leaf is evaluated, even when a sibling already decided the result, so the trace is complete
 * for the dry-run endpoint.
 *
 * Unknown at the top level is treated as "not firing" by callers: a rule fires only when
 * `value === true`. Because not(unknown) is unknown, a dead feed never fires a rule, even one that
 * is written as "not X".
 */

export type TriState = boolean | "unknown";

/** The triggering event. `type` is the bus event type, `data` its payload, `at` its timestamp (ms). */
export interface EvalEvent {
  type: string;
  data: unknown;
  at: number;
}

/** Latest known value of one event type. */
export interface LastEvent {
  data: unknown;
  at: number;
}

/** Map-like lookup of the latest event per type. A `Map<string, LastEvent>` satisfies this. */
export interface LastEventLookup {
  get(type: string): LastEvent | undefined;
}

export interface EvalContext {
  /** The triggering event, if any. Used for a field whose event type matches its type. */
  event?: EvalEvent | undefined;
  /** Latest event per type, used when the triggering event does not match, or for `last.*`. */
  last: LastEventLookup;
  /** WorldState snapshot, read by `world.*` fields. */
  world?: unknown;
  /** Current time in ms, for staleness. */
  now: number;
  /** A source whose `at` is more than this many ms before `now` is stale. Unset means never stale. */
  staleAfterMs?: number | undefined;
}

export interface LeafTrace {
  field: string;
  op: ConditionOp;
  expected: LeafValue | LeafValue[] | undefined;
  /** The value the leaf was evaluated against. Undefined when missing, stale or blocked. */
  actual: unknown;
  result: TriState;
}

export interface EvalResult {
  value: TriState;
  /** One entry per leaf, in evaluation order (depth-first, left to right). */
  leaves: LeafTrace[];
}

type Resolved =
  | { kind: "value"; value: unknown }
  | { kind: "missing" }
  | { kind: "stale" }
  | { kind: "blocked" };

const BLOCKED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const INDEX_PATTERN = /^(0|[1-9]\d{0,8})$/;
const MATCH_MAX_LENGTH = 1000;
const REGEX_CACHE_MAX = 256;

/** Longest names first, so "sound.tag" wins over any shorter prefix. */
const EVENT_TYPES_LONGEST_FIRST: readonly string[] = [...KNOWN_EVENT_TYPES].sort((a, b) => b.length - a.length);

const regexCache = new Map<string, RegExp | null>();

function compiledRegex(pattern: string): RegExp | null {
  const hit = regexCache.get(pattern);
  if (hit !== undefined) return hit;
  let compiled: RegExp | null;
  try {
    compiled = new RegExp(pattern);
  } catch {
    compiled = null;
  }
  if (regexCache.size >= REGEX_CACHE_MAX) regexCache.clear();
  regexCache.set(pattern, compiled);
  return compiled;
}

/** Splits a field into a known event type and the remaining path. Null when no known type matches. */
function matchEventType(path: string): { type: string; rest: string[] } | null {
  for (const type of EVENT_TYPES_LONGEST_FIRST) {
    if (path === type) return { type, rest: [] };
    if (path.startsWith(`${type}.`)) {
      return { type, rest: path.slice(type.length + 1).split(".") };
    }
  }
  return null;
}

/** Walks a dot path into a JSON-like value. Arrays take index segments; objects take own keys only. */
function walk(root: unknown, segments: readonly string[]): Resolved {
  let current: unknown = root;
  for (const segment of segments) {
    if (segment === "") return { kind: "missing" };
    if (BLOCKED_SEGMENTS.has(segment)) return { kind: "blocked" };
    if (Array.isArray(current)) {
      if (!INDEX_PATTERN.test(segment)) return { kind: "missing" };
      const index = Number(segment);
      if (index >= current.length) return { kind: "missing" };
      current = current[index];
    } else if (typeof current === "object" && current !== null && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return { kind: "missing" };
    }
  }
  return { kind: "value", value: current };
}

/** Resolves a source (the triggering event or a cached event) plus its remaining path, applying staleness. */
function fromSource(source: LastEvent | undefined, rest: readonly string[], ctx: EvalContext): Resolved {
  if (source === undefined) return { kind: "missing" };
  if (ctx.staleAfterMs !== undefined && ctx.now - source.at > ctx.staleAfterMs) return { kind: "stale" };
  return walk(source.data, rest);
}

/**
 * Field paths:
 *   world.<path>       ctx.world
 *   last.<type>.<path> latest cached event of that type (ignores the triggering event)
 *   <type>.<path>      the triggering event if its type matches, else the latest cached event of that type
 * Event types are matched by longest known prefix from KNOWN_EVENT_TYPES, so "sound.tag.kind" reads
 * type "sound.tag" at path "kind".
 */
function resolveField(field: string, ctx: EvalContext): Resolved {
  const parts = field.split(".");
  if (parts.some((part) => BLOCKED_SEGMENTS.has(part))) return { kind: "blocked" };

  const head = parts[0];
  if (head === "world") return walk(ctx.world, parts.slice(1));

  if (head === "last") {
    const match = matchEventType(parts.slice(1).join("."));
    if (match === null) return { kind: "missing" };
    return fromSource(ctx.last.get(match.type), match.rest, ctx);
  }

  const match = matchEventType(field);
  if (match === null) return { kind: "missing" };
  if (ctx.event !== undefined && ctx.event.type === match.type) {
    return fromSource({ data: ctx.event.data, at: ctx.event.at }, match.rest, ctx);
  }
  return fromSource(ctx.last.get(match.type), match.rest, ctx);
}

function compare(op: "gt" | "gte" | "lt" | "lte", actual: unknown, expected: unknown): boolean {
  if (!((typeof actual === "number" && typeof expected === "number") || (typeof actual === "string" && typeof expected === "string"))) {
    return false; // type mismatch is false, not unknown
  }
  switch (op) {
    case "gt":
      return actual > expected;
    case "gte":
      return actual >= expected;
    case "lt":
      return actual < expected;
    case "lte":
      return actual <= expected;
  }
}

/** Applies one op to a resolved, present value. `exists` is handled by the caller. */
function applyOp(op: ConditionOp, actual: unknown, expected: unknown): TriState {
  switch (op) {
    case "eq":
      return actual === expected;
    case "ne":
      return actual !== expected;
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return compare(op, actual, expected);
    case "in":
      return Array.isArray(expected) && expected.some((candidate) => candidate === actual);
    case "contains":
      if (typeof actual === "string" && typeof expected === "string") return actual.includes(expected);
      if (Array.isArray(actual)) return actual.some((item) => item === expected);
      return false;
    case "matches": {
      if (typeof actual !== "string" || typeof expected !== "string") return false;
      if (actual.length > MATCH_MAX_LENGTH) return false;
      const regex = compiledRegex(expected);
      return regex === null ? false : regex.test(actual);
    }
    case "exists":
      return true;
    default:
      return "unknown"; // unvalidated op: never fires
  }
}

function evaluateLeaf(leaf: { field: unknown; op: unknown; value?: unknown }, ctx: EvalContext): LeafTrace {
  const field = typeof leaf.field === "string" ? leaf.field : "";
  const op = leaf.op as ConditionOp;
  const expected = leaf.value as LeafValue | LeafValue[] | undefined;
  const trace = { field, op, expected };

  if (field === "") return { ...trace, actual: undefined, result: "unknown" };

  const resolved = resolveField(field, ctx);
  if (resolved.kind === "blocked" || resolved.kind === "stale") {
    return { ...trace, actual: undefined, result: "unknown" };
  }
  if (resolved.kind === "missing") {
    return { ...trace, actual: undefined, result: op === "exists" ? false : "unknown" };
  }
  if (op === "exists") return { ...trace, actual: resolved.value, result: true };
  return { ...trace, actual: resolved.value, result: applyOp(op, resolved.value, expected) };
}

function evalNode(node: unknown, ctx: EvalContext, leaves: LeafTrace[]): TriState {
  if (typeof node !== "object" || node === null) return "unknown";

  if ("all" in node) {
    const children: unknown = (node as { all: unknown }).all;
    if (!Array.isArray(children) || children.length === 0) return "unknown";
    let sawFalse = false;
    let sawUnknown = false;
    for (const child of children) {
      const value = evalNode(child, ctx, leaves);
      if (value === false) sawFalse = true;
      else if (value === "unknown") sawUnknown = true;
    }
    if (sawFalse) return false;
    return sawUnknown ? "unknown" : true;
  }

  if ("any" in node) {
    const children: unknown = (node as { any: unknown }).any;
    if (!Array.isArray(children) || children.length === 0) return "unknown";
    let sawTrue = false;
    let sawUnknown = false;
    for (const child of children) {
      const value = evalNode(child, ctx, leaves);
      if (value === true) sawTrue = true;
      else if (value === "unknown") sawUnknown = true;
    }
    if (sawTrue) return true;
    return sawUnknown ? "unknown" : false;
  }

  if ("not" in node) {
    const value = evalNode((node as { not: unknown }).not, ctx, leaves);
    return value === "unknown" ? "unknown" : !value;
  }

  if ("field" in node) {
    const trace = evaluateLeaf(node as { field: unknown; op: unknown; value?: unknown }, ctx);
    leaves.push(trace);
    return trace.result;
  }

  return "unknown";
}

/**
 * Evaluates a condition tree against a context. Pure: same inputs, same output.
 * Empty all/any lists and malformed nodes evaluate to "unknown" (the schema rejects them earlier anyway).
 */
export function evaluate(cond: Condition, ctx: EvalContext): EvalResult {
  const leaves: LeafTrace[] = [];
  const value = evalNode(cond, ctx, leaves);
  return { value, leaves };
}
