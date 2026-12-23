import { currentCallerLevel } from "./context.js";
import type { AccessLevel } from "./levels.js";
import { ACCESS_LEVELS } from "./levels.js";

/** One key per access level for one downstream app (PIGATEWAY_<APP>_KEY_<LEVEL>). */
export type LevelKeys = Partial<Record<AccessLevel, string>>;

/** The env name prefix of an app: `pirundown-designer` -> `PIRUNDOWN_DESIGNER`. */
export function appEnvPrefix(app: string): string {
  return app.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/** Reads PIGATEWAY_<APP>_KEY_<LEVEL> for one app. Unset levels are left out. */
export function levelKeysFromEnv(env: NodeJS.ProcessEnv, app: string): LevelKeys {
  const prefix = appEnvPrefix(app);
  return Object.fromEntries(
    ACCESS_LEVELS.map((level) => [level, env[`PIGATEWAY_${prefix}_KEY_${level.replace(/-/g, "_").toUpperCase()}`]?.trim() || undefined]).filter(
      (entry) => entry[1]
    )
  ) as LevelKeys;
}

/**
 * The auth headers for a downstream call. For a caller with a level key (set by the access gate), the key for that level
 * is sent. Without one, the app's legacy token is sent, as before. `xApiKey` also sends it as x-api-key, for the apps that
 * read that header.
 */
export function outboundAuth(token: string | undefined, levelKeys: LevelKeys | undefined, xApiKey = false): Record<string, string> {
  const level = currentCallerLevel();
  const key = level ? levelKeys?.[level] : undefined;
  const value = key ?? token;
  if (!value) return {};
  return xApiKey ? { authorization: `Bearer ${value}`, "x-api-key": value } : { authorization: `Bearer ${value}` };
}
