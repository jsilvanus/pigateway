/**
 * "Copy for AI" handoff for event rules: a markdown prompt that lets a frontier model write a rule JSON for the picontrol
 * Rules editor. Built at request time from the code: the schema limits and keyword lists come from src/rules, the live
 * event types from KNOWN_EVENT_TYPES, and the action catalog from the ActionRegistry. The venue comes from the profile.
 */
import { RULE_LIMITS } from "../rules/schema.js";
import { FORBIDDEN_ACTION_ID_PREFIXES, FORBIDDEN_HTTP_MARKERS } from "../rules/safety.js";
import {
  ACTION_TYPES,
  CONDITION_OPS,
  DEFAULT_TIMEZONE,
  HTTP_METHODS,
  KNOWN_EVENT_TYPES,
  REARM_POLICIES,
  RULE_MODES,
  WEEKDAYS,
} from "../rules/types.js";
import { RULE_HANDOFF_EXAMPLES } from "./examples.js";
import { venueMarkdown, type VenueView } from "./venue.js";
import type { EventFieldSample } from "./event-fields.js";

/** The subset of ActionRegistry the handoff needs. */
export interface HandoffActionDefinition {
  id: string;
  name: string;
  description: string;
  available: boolean;
  params: Record<string, { type: string; required?: boolean | undefined; description?: string | undefined; enum?: Array<string | number> | undefined }>;
}

export interface RulesHandoffInput {
  venue: VenueView | null;
  actions: HandoffActionDefinition[];
  /** Field names per event type, from the live buffer (sampleEventFields). */
  eventFields: EventFieldSample[];
}

const code = (s: string) => `\`${s}\``;

function eventFieldLines(samples: EventFieldSample[]): string {
  return samples
    .map((s) => {
      if (!s.observed) return `- ${code(s.type)}: not seen since the gateway started; fields unknown`;
      return `- ${code(s.type)}: ${s.fields.map(code).join(", ") || "(no fields)"}`;
    })
    .join("\n");
}

function actionLines(actions: HandoffActionDefinition[]): string {
  if (actions.length === 0) return "No actions are registered on this gateway.";
  return actions
    .map((a) => {
      const params = Object.entries(a.params).map(([name, p]) => {
        const req = p.required ? "required" : "optional";
        const en = p.enum ? `, one of ${p.enum.map((v) => JSON.stringify(v)).join("|")}` : "";
        return `${name} (${p.type}, ${req}${en})${p.description ? `: ${p.description}` : ""}`;
      });
      const tag = a.available ? "" : " _(not available on this gateway right now)_";
      return `- ${code(a.id)}${tag}: ${a.description}${params.length ? `\n  params: ${params.join("; ")}` : ""}`;
    })
    .join("\n");
}

export function buildRulesHandoffMarkdown(input: RulesHandoffInput): string {
  const examples = RULE_HANDOFF_EXAMPLES.map(
    (e) => `### ${e.title}\n\n\`\`\`json\n${JSON.stringify(e.rule, null, 2)}\n\`\`\``,
  ).join("\n\n");
  return [
    "# Event rule handoff (pigateway)",
    "",
    "Write one event rule as a JSON object that follows this format. Reply with only the JSON in one code block, no prose.",
    "New rules are `dry` and unarmed. Do not set `mode: live` or `armed: true` unless the operator asks for it.",
    "",
    "## Rule fields",
    "",
    `- ${code("id")} (required): 1-64 characters of a-z, 0-9, hyphen. Also the file name.`,
    `- ${code("name")}: up to ${RULE_LIMITS.nameMaxLength} characters.`,
    `- ${code("enabled")}: boolean, default true. ${code("mode")}: ${RULE_MODES.map(code).join(" or ")}, default "dry".`,
    `- ${code("armed")}: boolean, default false. Lets action and http steps run in a live rule.`,
    `- ${code("tags")}: up to ${RULE_LIMITS.maxTags} tags, each a-z, 0-9, hyphen, up to 32 characters.`,
    `- ${code("trigger.events")} (required): 1 to ${RULE_LIMITS.maxTriggerEvents} event types from the list below, no duplicates.`,
    `- ${code("when")} (required): a condition tree, optionally with ${code("for")} (a duration) at the top. At most ${RULE_LIMITS.maxLeaves} leaves and ${RULE_LIMITS.maxDepth} levels.`,
    `- ${code("window")}: optional ${code("{ days, from, to, tz }")}. days from ${WEEKDAYS.map((d) => d).join(", ")}; from and to are HH:MM (no midnight wrap); tz defaults to ${DEFAULT_TIMEZONE}.`,
    `- ${code("cooldown")}, ${code("debounce")}, ${code("staleAfter")}: durations like "20s", "10m", "2h" (default cooldown and debounce "0s").`,
    `- ${code("rearm")}: ${REARM_POLICIES.map(code).join(" or ")}, default "on-false".`,
    `- ${code("then")} (required): 1 to ${RULE_LIMITS.maxActionsPerList} actions. ${code("else")}: up to ${RULE_LIMITS.maxActionsPerList} actions, run when the condition recovers.`,
    "",
    "## Conditions",
    "",
    `- Combine with ${code("all")} and ${code("any")} (non-empty lists) and ${code("not")} (one condition).`,
    `- A leaf is ${code('{ "field": "youtube.state", "op": "eq", "value": "offline" }')}. Ops: ${CONDITION_OPS.map(code).join(", ")}.`,
    `- ${code("exists")} takes no value. ${code("in")} takes a non-empty list of up to ${RULE_LIMITS.maxInValues} scalars. ${code("matches")} takes a regex up to ${RULE_LIMITS.maxRegexLength} characters.`,
    `- Field paths: ${code("<type>.<path>")} (the triggering event, or the latest cached one), ${code("last.<type>.<path>")} (always the latest cached one), ${code("world.<path>")} (the derived world snapshot).`,
    "- A leaf is unknown when its source is missing or older than staleAfter. A rule fires only when the whole condition is true.",
    "",
    "## Event types and their fields",
    "",
    "Use the field names below in conditions. They are read from the newest event of each type the gateway holds, so they match the running code. A type marked as not seen has no known fields: do not invent them.",
    "",
    eventFieldLines(input.eventFields),
    "",
    "## Actions (then and else)",
    "",
    `Action types: ${ACTION_TYPES.map(code).join(", ")}.`,
    `- ${code("notify")}: ${code("contact")} (contact slug, a-z 0-9 hyphen, up to 64), ${code("subject")} (1-200), ${code("body")} (1-1000). ${code("{{time}}")} and ${code("{{rule}}")} are filled in.`,
    `- ${code("emit")}: optional ${code("data")} object. Publishes a rule event on the bus.`,
    `- ${code("rule")}: ${code("ruleId")}, ${code("enabled")} (boolean), optional ${code("for")}. Enables or disables another rule; a rule cannot target itself.`,
    `- ${code("action")}: ${code("id")} from the catalog below, optional ${code("params")}. Needs the master switch, a live rule and armed.`,
    `- ${code("http")}: ${code("target")} (a named target), ${code("method")} (${HTTP_METHODS.join(", ")}), ${code("path")} (starts with /), optional ${code("body")}. Same gates as action.`,
    "",
    "Action catalog on this gateway:",
    "",
    actionLines(input.actions),
    "",
    "## Hard limits",
    "",
    `- Sound is never an action. Action ids starting with ${FORBIDDEN_ACTION_ID_PREFIXES.map(code).join(", ")} are rejected, and http paths or targets containing ${FORBIDDEN_HTTP_MARKERS.map(code).join(", ")} are rejected. Reading sound fields is fine.`,
    "- There is no audio action (no TTS, no test tone).",
    "",
    venueMarkdown(input.venue),
    "",
    "## Examples (each one validates with the gateway)",
    "",
    examples,
  ].join("\n");
}
