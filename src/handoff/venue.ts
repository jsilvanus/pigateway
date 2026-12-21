/**
 * Venue section for the AI handoffs. Reads the site profile (VENUE_PROFILE_PATH, YAML or JSON) and keeps only labels and
 * ids, in an allow-list. Anything that looks like a network address, a URL or a secret is dropped, so no IPs, logins,
 * PINs or stream URLs reach the text. Same rules as pirundown-designer's handoff.
 */
import { readFileSync } from "node:fs";
import { parse } from "yaml";

export interface VenueItem {
  id: string;
  label: string;
  notes?: string;
}

export interface VenueCamera extends VenueItem {
  presets: string[];
}

export interface VenueView {
  name?: string | undefined;
  cameras: VenueCamera[];
  switcherInputs: VenueItem[];
  screens: VenueItem[];
  tallyUnits: VenueItem[];
}

const IP_LIKE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;
const SECRET_KEY = /(pin|password|passwd|secret|token|key|credential)/i;

function clean(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const s = String(value).trim();
  if (!s || IP_LIKE.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || SECRET_KEY.test(s)) return undefined;
  return s;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const asList = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];

function items(raw: unknown): VenueItem[] {
  return asList(raw).flatMap((e) => {
    const id = clean(e.id);
    const label = clean(e.label) ?? id;
    if (!id || !label) return [];
    const notes = clean(e.notes);
    return [{ id, label, ...(notes ? { notes } : {}) }];
  });
}

/** Allow-list a profile already in the venue shape (cameras, switcherInputs, screens, tallyUnits). */
export function sanitizeVenue(raw: unknown): VenueView {
  const rec = asRecord(raw);
  return {
    name: clean(rec.name),
    cameras: asList(rec.cameras).flatMap((c) => {
      const base = items([c])[0];
      if (!base) return [];
      const presets = Array.isArray(c.presets) ? c.presets.map(clean).filter((p): p is string => !!p) : [];
      return [{ ...base, presets }];
    }),
    switcherInputs: items(rec.switcherInputs),
    screens: items(rec.screens),
    tallyUnits: items(rec.tallyUnits),
  };
}

/** Map the Pi Ecosystem site profile (devices / venue sections, e.g. keskuskirkko venue-profile.yaml). Labels and ids only. */
export function fromSiteProfile(raw: unknown): VenueView {
  const root = asRecord(raw);
  const venue = asRecord(root.venue);
  const devices = asRecord(root.devices);
  const switcher = asRecord(devices.videoSwitcher);
  const matrix = asRecord(devices.videoMatrix);
  const tallies = asRecord(devices.tallies);
  const cameras: VenueCamera[] = asList(devices.cameras).flatMap((c) => {
    const num = String(c.id ?? "").match(/(\d+)$/)?.[1];
    const label = clean(c.name) ?? clean(c.id);
    return num && label ? [{ id: num, label, presets: [] }] : [];
  });
  const switcherInputs: VenueItem[] = Object.entries(asRecord(switcher.inputs)).flatMap(([key, value]) => {
    const e = asRecord(value);
    if (e.status === "unused") return [];
    const label = clean(e.role) ?? clean(e.name);
    return label ? [{ id: key, label }] : [];
  });
  const screens: VenueItem[] = Object.entries(asRecord(matrix.outputs)).flatMap(([key, value]) => {
    const e = asRecord(value);
    const label = clean(e.name);
    const notes = clean(e.description);
    return label ? [{ id: key, label, ...(notes ? { notes } : {}) }] : [];
  });
  const tallyUnits: VenueItem[] = asList(tallies.units).flatMap((u) => {
    const id = clean(u.id);
    const target = clean(u.targetCamera);
    return id ? [{ id, label: target ? `tally for camera ${target}` : `tally unit ${id}` }] : [];
  });
  return { name: clean(venue.name), cameras, switcherInputs, screens, tallyUnits };
}

/** Reads VENUE_PROFILE_PATH. Null when unset or unreadable (the handoff then says so). */
export function loadVenue(path: string | undefined): VenueView | null {
  if (!path) return null;
  try {
    const raw = parse(readFileSync(path, "utf8"));
    return "devices" in asRecord(raw) ? fromSiteProfile(raw) : sanitizeVenue(raw);
  } catch {
    return null;
  }
}

const line = (i: VenueItem) => `- \`${i.id}\`: ${i.label}${i.notes ? ` (${i.notes})` : ""}`;

/** The venue as markdown. Only the fields the handoff uses. */
export function venueMarkdown(venue: VenueView | null): string {
  if (!venue) {
    return "## Venue\n\nNo venue profile is loaded on this gateway. Ask the operator for the camera numbers, switcher inputs and screens before writing rules that name them.";
  }
  const sec = (title: string, body: string[], empty: string) =>
    [`### ${title}`, "", ...(body.length ? body : [empty]), ""].join("\n");
  return [
    "## Venue",
    "",
    venue.name ? `Site: ${venue.name}` : "",
    "",
    sec(
      "Cameras",
      venue.cameras.map((c) => `${line(c)}${c.presets.length ? ` presets: ${c.presets.join(", ")}` : ""}`),
      "none listed",
    ),
    sec("Switcher inputs", venue.switcherInputs.map(line), "none listed"),
    sec("Screens (matrix outputs)", venue.screens.map(line), "none listed"),
    sec("Tally units", venue.tallyUnits.map(line), "none listed"),
  ].join("\n");
}
