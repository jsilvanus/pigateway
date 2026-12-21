import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRule } from "../src/rules/schema.js";
import { RULE_HANDOFF_EXAMPLES } from "../src/handoff/examples.js";
import { buildRulesHandoffMarkdown } from "../src/handoff/rules-handoff.js";
import { loadVenue, sanitizeVenue, fromSiteProfile, venueMarkdown } from "../src/handoff/venue.js";
import { leafPaths, sampleEventFields } from "../src/handoff/event-fields.js";
import { KNOWN_EVENT_TYPES } from "../src/rules/types.js";

const action = {
  id: "atem.cut",
  name: "Cut",
  description: "Cut the program output",
  available: true,
  params: { input: { type: "number", required: true, description: "source" } },
};

test("every handoff example validates with the gateway rule validator", () => {
  for (const example of RULE_HANDOFF_EXAMPLES) {
    const literal = JSON.parse(JSON.stringify(example.rule).split("<contact-slug>").join("contact-slug"));
    const result = validateRule(literal);
    assert.equal(result.ok, true, `${example.title}: ${result.ok ? "" : result.errors.join("; ")}`);
  }
});

test("the rules handoff lists the live event types and the action catalog", () => {
  const md = buildRulesHandoffMarkdown({ venue: null, actions: [action], eventFields: sampleEventFields([], KNOWN_EVENT_TYPES) });
  assert.match(md, /`youtube`/);
  assert.match(md, /`atem.cut`/);
  assert.match(md, /Hard limits/);
  assert.match(md, /No venue profile is loaded/);
});

test("the venue keeps labels and drops addresses, URLs and secrets", () => {
  const venue = sanitizeVenue({
    name: "Test church",
    cameras: [{ id: "1", label: "Altar", presets: ["altar", "192.168.1.21", "pin 1234"] }, { id: "2", label: "http://10.0.0.5/cam" }],
    switcherInputs: [{ id: "1", label: "Lectern" }],
    screens: [{ id: "4", label: "Screen 4", notes: "mirrors 3 password=x" }],
    tallyUnits: [{ id: "10.0.0.104", label: "tally" }],
  });
  const md = venueMarkdown(venue);
  assert.match(md, /Altar/);
  assert.doesNotMatch(md, /192\.168|10\.0\.0|http|pin 1234|password/);
  assert.match(md, /Screen 4/);
});

test("the site profile maps devices to the venue view", () => {
  const view = fromSiteProfile({
    venue: { name: "Keskuskirkko" },
    devices: {
      cameras: [{ id: "cam-2", name: "Wide", ip: "192.168.1.22" }],
      videoSwitcher: { inputs: { 1: { role: "Lectern", status: "used" }, 2: { role: "Unused", status: "unused" } } },
      videoMatrix: { outputs: { 4: { name: "Screen 4", description: "mirrors 3" } } },
      tallies: { units: [{ id: "tally01", targetCamera: "2" }] },
    },
  });
  const md = venueMarkdown(view);
  assert.match(md, /Keskuskirkko/);
  assert.match(md, /Wide/);
  assert.match(md, /Lectern/);
  assert.doesNotMatch(md, /Unused|192\.168/);
  assert.equal(loadVenue(undefined), null);
  const dir = mkdtempSync(join(tmpdir(), "venue-"));
  const file = join(dir, "venue.yaml");
  writeFileSync(file, "name: Test\ncameras:\n  - id: \"1\"\n    label: Altar\n    presets: [altar]\n");
  assert.equal(loadVenue(file)?.cameras[0]?.label, "Altar");
});

test("event fields come from the newest event of each type, as leaf paths", () => {
  const events = [
    { type: "youtube", data: { state: "live", old: true }, at: 1 },
    { type: "youtube", data: { state: "offline", viewers: 0 }, at: 2 },
    { type: "pivoice", data: { stale: false, bands: [{ db: -7 }] }, at: 3 },
  ];
  const samples = sampleEventFields(events, KNOWN_EVENT_TYPES);
  const yt = samples.find((s) => s.type === "youtube");
  assert.equal(yt?.observed, true);
  assert.deepEqual(yt?.fields.sort(), ["youtube.state (string)", "youtube.viewers (number)"]);
  const pv = samples.find((s) => s.type === "pivoice");
  assert.deepEqual(pv?.fields.sort(), ["pivoice.bands[].db (number)", "pivoice.stale (boolean)"]);
  assert.equal(samples.find((s) => s.type === "atem")?.observed, false);
  assert.deepEqual(leafPaths({ a: { b: null } }), ["a.b (null)"]);
});

test("the rules handoff says which types are not seen", () => {
  const md = buildRulesHandoffMarkdown({
    venue: null,
    actions: [],
    eventFields: [{ type: "atem", observed: false, fields: [] }, { type: "youtube", observed: true, fields: ["youtube.state (string)"] }],
  });
  assert.match(md, /`atem`: not seen since the gateway started/);
  assert.match(md, /`youtube`: `youtube.state \(string\)`/);
});
