import { HTTP_METHODS, type HttpMethod } from "./types.js";

/**
 * Named HTTP targets for `http` rule actions, from PIGATEWAY_RULES_HTTP_TARGETS. Rules never name a URL:
 * they name a target, and the method and path must match one of its allow entries.
 *
 * Only loopback and RFC 1918 private addresses are accepted as hosts, so a rule can never reach the internet.
 * Invalid JSON ignores every target. A target with a bad host, scheme or allow list is dropped (and reported);
 * the other targets still load.
 */

export interface HttpAllowEntry {
  method: HttpMethod;
  pathPrefix: string;
}

export interface HttpTarget {
  name: string;
  baseUrl: string;
  token?: string | undefined;
  allow: HttpAllowEntry[];
}

export interface HttpTargetParseResult {
  targets: Map<string, HttpTarget>;
  /** Human-readable config problems, no secrets. Logged once at startup. */
  problems: string[];
}

const NAME_PATTERN = /^[a-z0-9-]{1,64}$/i;

/** True for IPv4 loopback (127/8), RFC 1918 private ranges, IPv6 loopback and the name localhost. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((part) => Number(part) > 255)) return false;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseTarget(name: string, raw: unknown): { target?: HttpTarget; problem?: string } {
  if (!NAME_PATTERN.test(name)) return { problem: `target "${name}": name must be letters, digits or dashes` };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { problem: `target "${name}": must be an object` };
  const record = raw as Record<string, unknown>;

  const baseRaw = record["baseUrl"];
  if (typeof baseRaw !== "string") return { problem: `target "${name}": baseUrl must be a string` };
  let base: URL;
  try {
    base = new URL(baseRaw);
  } catch {
    return { problem: `target "${name}": baseUrl is not a URL` };
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return { problem: `target "${name}": baseUrl must be http or https` };
  if (base.username !== "" || base.password !== "") return { problem: `target "${name}": baseUrl must not contain credentials` };
  if (!isPrivateHost(base.hostname)) {
    return { problem: `target "${name}": host ${base.hostname} is not loopback or private (RFC 1918); target ignored` };
  }

  const tokenRaw = record["token"];
  if (tokenRaw !== undefined && typeof tokenRaw !== "string") return { problem: `target "${name}": token must be a string` };

  const allowRaw = record["allow"];
  if (!Array.isArray(allowRaw) || allowRaw.length === 0) return { problem: `target "${name}": allow must be a non-empty list` };
  const allow: HttpAllowEntry[] = [];
  for (const item of allowRaw) {
    const entry = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    const method = entry["method"];
    const prefix = entry["pathPrefix"];
    if (typeof method !== "string" || !(HTTP_METHODS as readonly string[]).includes(method)) {
      return { problem: `target "${name}": allow method must be one of ${HTTP_METHODS.join(", ")}` };
    }
    if (typeof prefix !== "string" || !prefix.startsWith("/") || prefix.includes("..") || prefix.includes("://")) {
      return { problem: `target "${name}": allow pathPrefix must start with "/"` };
    }
    allow.push({ method: method as HttpMethod, pathPrefix: prefix });
  }

  const target: HttpTarget = { name, baseUrl: base.origin + base.pathname.replace(/\/$/, ""), allow };
  if (tokenRaw !== undefined && tokenRaw !== "") target.token = tokenRaw;
  return { target };
}

/** Parses PIGATEWAY_RULES_HTTP_TARGETS. Pure; never throws. */
export function parseHttpTargets(raw: string | undefined): HttpTargetParseResult {
  const targets = new Map<string, HttpTarget>();
  const problems: string[] = [];
  if (raw === undefined || raw.trim() === "") return { targets, problems };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The error text of JSON.parse can echo part of the input, which may hold a token, so it is not included.
    return { targets, problems: ["PIGATEWAY_RULES_HTTP_TARGETS is not valid JSON; no HTTP targets loaded"] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { targets, problems: ["PIGATEWAY_RULES_HTTP_TARGETS must be a JSON object keyed by target name"] };
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const result = parseTarget(name, value);
    if (result.target) targets.set(name, result.target);
    else if (result.problem) problems.push(result.problem);
  }
  return { targets, problems };
}
