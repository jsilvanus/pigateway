import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Tunnus subject events (user.deleted, user.disabled, user.enabled) arrive signed with
 * `X-Tunnus-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. A delivery older
 * than the tolerance is refused, so a captured request cannot be replayed later.
 */
export const TUNNUS_HOOK_PATH = "/api/v1/tunnus/hook";
export const TUNNUS_HOOK_TOLERANCE_SECONDS = 300;

export type SignatureResult = { ok: true } | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export function verifyTunnusSignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds: number = TUNNUS_HOOK_TOLERANCE_SECONDS
): SignatureResult {
  if (!header) return { ok: false, reason: "missing" };
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    })
  );
  const t = Number(parts.t);
  const v1 = parts.v1 ?? "";
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/i.test(v1)) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "stale" };
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`, "utf8").digest();
  const given = Buffer.from(v1, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "mismatch" };
  return { ok: true };
}

export interface TunnusHookRelay {
  /** The Pi-side receiver, e.g. https://pipgm.example/api/v1/tunnus/events */
  url: string;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/** Forwards a verified Tunnus event body to piprogram. Returns the HTTP status the receiver answered. */
export async function relayTunnusEvent(relay: TunnusHookRelay, rawBody: string): Promise<number> {
  const doFetch = relay.fetchImpl ?? fetch;
  const res = await doFetch(relay.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(relay.apiKey ? { Authorization: `Bearer ${relay.apiKey}` } : {})
    },
    body: rawBody
  });
  return res.status;
}
