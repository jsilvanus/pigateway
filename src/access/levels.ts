/**
 * Access levels, the shared contract for the pi apps (piecosystem docs/access-levels.md):
 *
 *   admin > setup > operate > content-creation > view
 *
 * Each level includes the ones below it. Enforcement is per app and off by default (PIGATEWAY_ACCESS_ENFORCE).
 */
export const ACCESS_LEVELS = ["view", "content-creation", "operate", "setup", "admin"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

const RANK: Record<AccessLevel, number> = {
  view: 0,
  "content-creation": 1,
  operate: 2,
  setup: 3,
  admin: 4
};

/** True when the caller's level includes the level a route needs. An unknown caller level never passes. */
export function levelAtLeast(have: AccessLevel | undefined, need: AccessLevel): boolean {
  return have !== undefined && RANK[have] >= RANK[need];
}

/** off: no check. log: check and log refusals, still serve. on: refuse with 401 or 403. */
export type AccessEnforce = "off" | "log" | "on";

export function parseAccessEnforce(value: string | undefined): AccessEnforce {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "off") return "off";
  if (v === "log" || v === "on") return v;
  throw new Error(`PIGATEWAY_ACCESS_ENFORCE must be off, log or on (got "${value}")`);
}

/** Env name of the static key bound to one level: PIGATEWAY_KEY_<LEVEL>, e.g. PIGATEWAY_KEY_CONTENT_CREATION. */
export function accessKeyEnvName(level: AccessLevel): string {
  return `PIGATEWAY_KEY_${level.replace(/-/g, "_").toUpperCase()}`;
}

/** The shape of an OIDC user that the level is read from (see auth/oidc.ts). */
export interface LevelSource {
  isAdmin: boolean;
  isSetup?: boolean | undefined;
  isOperator: boolean;
  /** The Canva operate group: operate, but on the Canva routes in the existing checks. */
  isCanvaOperate?: boolean | undefined;
  canCanva: boolean;
  isViewer: boolean;
}

/**
 * The level of a Tunnus person, from their groups: admin groups give admin, setup groups give setup, operator groups give
 * operate, Canva operate gives operate, Canva write gives content-creation, viewer groups give view. Undefined when none of them match.
 */
export function levelFromTunnusUser(user: LevelSource): AccessLevel | undefined {
  if (user.isAdmin) return "admin";
  if (user.isSetup) return "setup";
  if (user.isOperator || user.isCanvaOperate) return "operate";
  if (user.canCanva) return "content-creation";
  if (user.isViewer) return "view";
  return undefined;
}
