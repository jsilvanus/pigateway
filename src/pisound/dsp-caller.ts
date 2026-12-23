import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { isIpWhitelisted } from "../ip-whitelist.js";

/**
 * Who is calling a pisound DSP route, decided by the gateway and never by a header a client sent.
 *
 * - `lan`: the call came in on the LAN. Either through the picontrol LAN UI listener (the in-process forward, see
 *   ui-setup.ts, role "lan"), or straight to the gateway from an address in PIGATEWAY_AUTH_ALLOWED_HOSTS.
 * - `admin`: the caller is an admin by the gateway's existing mechanism: a verified Tunnus token with the
 *   picontrol-admin group (`user.isAdmin`, from oidc.ts), either as a Bearer token on the gateway or as an OIDC
 *   session on the LAN UI listener. A PIN session is never admin.
 *
 * Writes need `lan`. The pisound role header is sent only for `lan && admin` (see pisound-routes.ts).
 */
export interface DspCaller {
  lan: boolean;
  admin: boolean;
}

/**
 * Process-local secret that the picontrol UI forward adds to the requests it runs in-process. It is generated at
 * start-up and never leaves this process, so a client calling the gateway port cannot produce it.
 */
export const UI_FORWARD_HEADER = "x-pigateway-ui-forward";
export const UI_FORWARD_TOKEN = randomBytes(32).toString("hex");

/** The picontrol UI forward marks its in-process calls with the secret, the listener role and (for admins) "1". */
export const UI_ROLE_HEADER = "x-pigateway-ui-role";
export const UI_ADMIN_HEADER = "x-pigateway-ui-admin";
/** The Tunnus subject of the signed-in user; not sent for a PIN session, which names no person. */
export const UI_SUBJECT_HEADER = "x-pigateway-ui-subject";

/**
 * True when the call is the picontrol UI forward's in-process call (ui-setup.ts), proven by the process-local secret.
 * Shared by the DSP and rules callers; a forwarded call's rights never come from the gateway API key it carries.
 */
export function isUiForward(request: FastifyRequest): boolean {
  const given = request.headers[UI_FORWARD_HEADER];
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(UI_FORWARD_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The verified Tunnus subject of the caller: from a Bearer token, or from the session of the picontrol UI. */
export function callerSubject(request: FastifyRequest): string | undefined {
  if (isUiForward(request)) {
    const subject = request.headers[UI_SUBJECT_HEADER];
    return typeof subject === "string" && subject ? subject : undefined;
  }
  return (request as unknown as { user?: { sub?: string } }).user?.sub;
}

export function dspCaller(request: FastifyRequest, authAllowedHosts?: string[]): DspCaller {
  if (isUiForward(request)) {
    const lan = request.headers[UI_ROLE_HEADER] === "lan";
    return { lan, admin: lan && request.headers[UI_ADMIN_HEADER] === "1" };
  }
  // Direct call to the gateway: the LAN is the address allow-list; admin comes from the Tunnus token the auth hook verified.
  const user = (request as unknown as { user?: { isAdmin?: boolean } }).user;
  return { lan: isIpWhitelisted(request.ip, authAllowedHosts), admin: user?.isAdmin === true };
}
