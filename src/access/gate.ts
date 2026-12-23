import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { isIpWhitelisted } from "../ip-whitelist.js";
import { levelAtLeast, levelFromTunnusUser, type AccessEnforce, type AccessLevel, type LevelSource } from "./levels.js";
import { requiredAccessFor } from "./route-levels.js";

/** The part of the Tunnus verifier that the gate uses (auth/oidc.ts OidcVerifier). */
export interface GateVerifier {
  verify(token: string): Promise<LevelSource & { sub: string }>;
}

export interface AccessGateOptions {
  mode: AccessEnforce;
  /** PIGATEWAY_API_KEY: the existing full key, treated as admin so today's callers keep working. */
  apiKey?: string | undefined;
  /** PIGATEWAY_KEY_<LEVEL>: one static key per level. */
  levelKeys?: Partial<Record<AccessLevel, string>> | undefined;
  /** Hosts that skip the check (PIGATEWAY_AUTH_ALLOWED_HOSTS). Kept until the operator PC has its own Tunnus identity. */
  allowedHosts?: string[] | undefined;
  verifier?: GateVerifier | undefined;
}

type Caller =
  | { kind: "tunnus"; level: AccessLevel | undefined; sub: string }
  | { kind: "key"; level: AccessLevel }
  | { kind: "allowed-host" }
  | { kind: "none"; invalidToken: boolean };

export interface GateDecision {
  allow: boolean;
  /** The caller's verified level, when the caller has one (set for the outbound key choice). */
  level?: AccessLevel | undefined;
  /** The Tunnus subject of a person caller (never sent to the Pi apps; mapped to an actor ID). */
  sub?: string | undefined;
  statusCode: 401 | 403 | 200;
  message: string;
  need: string;
  have: string;
  via: string;
}

const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * The level check for /api/v1. Who the caller is: a Tunnus Bearer (level from its groups), the existing API key (admin),
 * or a per-level key (PIGATEWAY_KEY_<LEVEL>). Hosts on the allowed list pass as before.
 * The app only calls evaluate when the mode is not off; in log mode the caller is still served (see app.ts).
 */
export function createAccessGate(options: AccessGateOptions) {
  const keys = Object.entries(options.levelKeys ?? {}).filter((entry): entry is [AccessLevel, string] => Boolean(entry[1]));

  async function identify(request: FastifyRequest): Promise<Caller> {
    const header = request.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    const apiKeyHeader = typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"].trim() : undefined;
    const token = bearer || apiKeyHeader;

    if (options.verifier && bearer && bearer.startsWith("ey")) {
      try {
        const user = await options.verifier.verify(bearer);
        return { kind: "tunnus", level: levelFromTunnusUser(user), sub: user.sub };
      } catch {
        return { kind: "none", invalidToken: true };
      }
    }
    if (token && options.apiKey && sameSecret(token, options.apiKey)) return { kind: "key", level: "admin" };
    if (token) {
      for (const [level, key] of keys) if (sameSecret(token, key)) return { kind: "key", level };
    }
    if (options.allowedHosts && isIpWhitelisted(request.ip, options.allowedHosts)) return { kind: "allowed-host" };
    return { kind: "none", invalidToken: false };
  }

  return {
    mode: options.mode,
    async evaluate(request: FastifyRequest): Promise<GateDecision> {
      const required = requiredAccessFor(request.method, request.url);
      if (required.level === "self") {
        return { allow: true, statusCode: 200, message: "", need: "self", have: "self", via: "self-checked" };
      }
      const need: AccessLevel = required.level;
      const caller = await identify(request);
      if (caller.kind === "allowed-host") {
        return { allow: true, statusCode: 200, message: "", need, have: "allowed-host", via: "allowed-host" };
      }
      if (caller.kind === "none") {
        return {
          allow: false,
          statusCode: 401,
          message: caller.invalidToken ? "Invalid Tunnus Bearer token" : "A Tunnus Bearer token or an access key is required",
          need,
          have: "none",
          via: caller.invalidToken ? "invalid-token" : "no-token"
        };
      }
      const have = caller.level;
      const via = caller.kind === "tunnus" ? "tunnus" : "key";
      if (levelAtLeast(have, need)) {
        return { allow: true, level: have, sub: caller.kind === "tunnus" ? caller.sub : undefined, statusCode: 200, message: "", need, have: have ?? "none", via };
      }
      return { allow: false, level: have, statusCode: 403, message: `This needs the ${need} level`, need, have: have ?? "none", via };
    }
  };
}
