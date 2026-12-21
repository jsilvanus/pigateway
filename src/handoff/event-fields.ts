/**
 * Field names of each bus event type, as the rules engine sees them. Taken from the latest buffered event of each type,
 * so the list follows what the gateway really emits (and stays current with the code). A type with no event since the
 * gateway started has no list: its fields cannot be known, and the handoff says so.
 */
import type { BufferedEvent } from "../rules/event-buffer.js";

export interface EventFieldSample {
  type: string;
  observed: boolean;
  /** "<type>.<path> (<kind>)" entries, at most MAX_PATHS. */
  fields: string[];
}

export const MAX_PATHS = 120;
const MAX_DEPTH = 4;

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Leaf paths of a payload, dotted. Arrays are shown as [] and their first element is walked. */
export function leafPaths(value: unknown, prefix = "", depth = 0, out: string[] = []): string[] {
  if (out.length >= MAX_PATHS) return out;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return out;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      leafPaths(child, prefix ? `${prefix}.${key}` : key, depth + 1, out);
    }
    return out;
  }
  if (Array.isArray(value)) {
    const first = value[0];
    if (first !== undefined && first !== null && typeof first === "object" && depth < MAX_DEPTH) {
      leafPaths(first, `${prefix}[]`, depth + 1, out);
    } else {
      out.push(`${prefix} (array)`);
    }
    return out;
  }
  out.push(`${prefix} (${kindOf(value)})`);
  return out;
}

/** One entry per known event type, from the newest buffered event of that type. */
export function sampleEventFields(events: BufferedEvent[], knownTypes: readonly string[]): EventFieldSample[] {
  const latest = new Map<string, BufferedEvent>();
  for (const event of events) latest.set(event.type, event); // oldest first, so the last one wins
  return knownTypes.map((type) => {
    const event = latest.get(type);
    if (!event) return { type, observed: false, fields: [] };
    const paths = leafPaths(event.data).map((p) => `${type}.${p}`);
    return { type, observed: true, fields: paths.slice(0, MAX_PATHS) };
  });
}
