import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { relayTunnusEvent, verifyTunnusSignature } from "../src/tunnus/subject-hook.js";

const secret = "test-secret";
const body = JSON.stringify({ event: "user.deleted", sub: "abc", deleted_at: "2026-12-14T00:00:00Z", reason: "admin" });
const sign = (t: number, b = body) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${b}`, "utf8").digest("hex")}`;
const now = 1_800_000_000;

test("accepts a correct signature inside the tolerance", () => {
  assert.deepEqual(verifyTunnusSignature(sign(now), body, secret, now), { ok: true });
});

test("refuses a missing, malformed, stale, or wrong signature", () => {
  assert.deepEqual(verifyTunnusSignature(undefined, body, secret, now), { ok: false, reason: "missing" });
  assert.deepEqual(verifyTunnusSignature("garbage", body, secret, now), { ok: false, reason: "malformed" });
  assert.deepEqual(verifyTunnusSignature(sign(now - 400), body, secret, now), { ok: false, reason: "stale" });
  assert.deepEqual(verifyTunnusSignature(sign(now), body + " ", secret, now), { ok: false, reason: "mismatch" });
  assert.deepEqual(verifyTunnusSignature(sign(now), body, "other", now), { ok: false, reason: "mismatch" });
});

test("relays the raw body to piprogram with the API key", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
  const status = await relayTunnusEvent({ url: "https://pi.example/api/v1/tunnus/events", apiKey: "k", fetchImpl }, body);
  assert.equal(status, 202);
  assert.equal(seen?.init.body, body);
  assert.equal((seen?.init.headers as Record<string, string>).Authorization, "Bearer k");
});
