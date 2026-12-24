/**
 * Read-only "on air" detail from the ATEM state pigateway already keeps (atem-connection's state object).
 * It answers what picam needs to decide whether a camera may be on air. Nothing is sent to the switcher.
 *
 * Every field is published as unknown (null / "unknown") when the library does not give it for certain.
 * ATEM source numbers used here: 0 = black, 1..1999 = physical inputs, 2001..2999 = colour generators,
 * 3000..5999 = media players, 6000.. = SuperSource (as used by the ATEM protocol).
 */

export type OnAirProgramSource = "plain" | "superSource" | "media" | "unknown";

export interface OnAirUpstreamKeyer {
  keyer: number;
  onAir: boolean;
  /** Upstream keyers have no transition flag of their own; a running M/E transition is reported at mix-effect level. */
  inTransition: boolean;
  /** Fill source as an ATEM input number, or null when it is a SuperSource or media player or not known. */
  fillSource: number | null;
  kind: "dve" | "normal" | "unknown";
}

export interface OnAirDetail {
  programSource: OnAirProgramSource;
  /** True when a DVE keyer is on air. False when every keyer is known and none is a DVE on air. "unknown" otherwise. */
  pictureInPicture: boolean | "unknown";
  upstreamKeyers: OnAirUpstreamKeyer[] | "unknown";
  /** Other mix effects: "idle" when all are black with no transition, "active" when any is not, "unknown" if not read. */
  otherMixEffects: "idle" | "active" | "unknown";
}

interface RawKeyer {
  onAir?: unknown;
  fillSource?: unknown;
  mixEffectKeyType?: unknown;
  dveSettings?: unknown;
}

function programSourceOf(input: number): OnAirProgramSource {
  if (input >= 0 && input < 2000) return "plain";
  if (input >= 2001 && input < 3000) return "plain";
  if (input >= 3000 && input < 6000) return "media";
  if (input >= 6000 && input < 7000) return "superSource";
  return "unknown";
}

function fillOf(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;
  // Only plain sources give a fill the picam check can rely on.
  return programSourceOf(raw) === "plain" && raw >= 1 ? raw : null;
}

/** Builds the detail from the library state for one mix effect. Undefined when the state is not readable. */
export function readOnAirDetail(state: unknown, meIndex: number): OnAirDetail | undefined {
  const video = (state as { video?: { mixEffects?: unknown } } | undefined)?.video;
  const mixEffects = video?.mixEffects;
  if (!Array.isArray(mixEffects)) return undefined;
  const me = mixEffects[meIndex] as
    | {
        programInput?: unknown;
        transitionPosition?: { inTransition?: unknown };
        fadeToBlack?: { inTransition?: unknown };
        upstreamKeyers?: unknown;
      }
    | undefined;
  if (!me || typeof me.programInput !== "number") return undefined;

  const programSource = programSourceOf(me.programInput);

  // Other mix effects: any non-black program or running transition means they may carry a camera.
  let otherMixEffects: OnAirDetail["otherMixEffects"] = "idle";
  mixEffects.forEach((raw, index) => {
    if (index === meIndex || raw === undefined) return;
    const other = raw as { programInput?: unknown; transitionPosition?: { inTransition?: unknown } };
    if (typeof other.programInput !== "number" || other.transitionPosition === undefined) {
      if (otherMixEffects === "idle") otherMixEffects = "unknown";
      return;
    }
    if (other.programInput !== 0 || other.transitionPosition.inTransition === true) otherMixEffects = "active";
  });

  // Upstream keyers of this mix effect.
  let upstreamKeyers: OnAirUpstreamKeyer[] | "unknown" = [];
  if (!Array.isArray(me.upstreamKeyers)) {
    upstreamKeyers = "unknown";
  } else {
    const list: OnAirUpstreamKeyer[] = [];
    let unknownKeyer = false;
    me.upstreamKeyers.forEach((raw, index) => {
      if (raw === undefined || raw === null) return;
      const k = raw as RawKeyer;
      if (typeof k.onAir !== "boolean") unknownKeyer = true;
      const type = k.mixEffectKeyType;
      const kind: OnAirUpstreamKeyer["kind"] =
        type === 3 || (k.dveSettings !== undefined && k.dveSettings !== null) ? "dve" : type === undefined ? "unknown" : "normal";
      list.push({
        keyer: index + 1,
        onAir: k.onAir === true,
        inTransition: false,
        fillSource: fillOf(k.fillSource),
        kind,
      });
    });
    upstreamKeyers = unknownKeyer ? "unknown" : list;
  }

  let pictureInPicture: OnAirDetail["pictureInPicture"];
  if (upstreamKeyers === "unknown") pictureInPicture = "unknown";
  else if (upstreamKeyers.some((k) => k.kind === "dve" && k.onAir)) pictureInPicture = true;
  else if (upstreamKeyers.some((k) => k.kind === "unknown" && k.onAir)) pictureInPicture = "unknown";
  else pictureInPicture = false;

  return { programSource, pictureInPicture, upstreamKeyers, otherMixEffects };
}
