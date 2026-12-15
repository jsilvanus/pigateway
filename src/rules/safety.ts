import type { RuleAction } from "./types.js";

/**
 * Sound is never a rule action. Rules may read pisound/sound events as triggers,
 * but no action may reach pisound, DSP, AGC, Soundweb or the mixer. These checks run
 * at validation time; the engine will repeat them at run time.
 */
export const FORBIDDEN_ACTION_ID_PREFIXES = [
  "pisound",
  "sound",
  "dsp",
  "agc",
  "soundweb",
  "mixer",
] as const;

/** Substrings that may not appear in an http target name or in an http path. */
export const FORBIDDEN_HTTP_MARKERS = [
  "/dsp",
  "/agc",
  "pisound",
  "sound",
  "soundweb",
  "mixer",
] as const;

/** Returns one human-readable reason per safety violation. Empty array means the action is allowed. */
export function safetyIssues(action: RuleAction): string[] {
  const issues: string[] = [];
  if (action.type === "action") {
    const id = action.id.trim().toLowerCase();
    const hit = FORBIDDEN_ACTION_ID_PREFIXES.find((prefix) => id.startsWith(prefix));
    if (hit) {
      issues.push(`action id "${action.id}" is a sound/DSP action; rules may never run it`);
    }
  }
  if (action.type === "http") {
    const target = action.target.toLowerCase();
    const path = action.path.toLowerCase();
    if (FORBIDDEN_HTTP_MARKERS.some((marker) => target.includes(marker))) {
      issues.push(`http target "${action.target}" is a sound/DSP target; rules may never call it`);
    }
    if (FORBIDDEN_HTTP_MARKERS.some((marker) => path.includes(marker))) {
      issues.push(`http path "${action.path}" is a sound/DSP path; rules may never call it`);
    }
  }
  return issues;
}

/** Why an action or http step does not run. "open" means it may run. */
export type ActionGate = "master-off" | "not-live" | "not-armed" | "open";

/**
 * Run-time gate for the dangerous classes (`action` and `http`). All three must hold:
 * the global master switch (PIGATEWAY_RULES_ACT=on), the rule in `live` mode, and the rule armed.
 * Checked in this order, so the first failing reason is reported.
 */
export function actionGate(rule: { mode: string; armed: boolean }, masterSwitchOn: boolean): ActionGate {
  if (!masterSwitchOn) return "master-off";
  if (rule.mode !== "live") return "not-live";
  if (!rule.armed) return "not-armed";
  return "open";
}

/** True when the value is plain JSON: null, string, finite number, boolean, arrays and plain objects of those. */
export function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item, depth + 1));
  }
  return false;
}
