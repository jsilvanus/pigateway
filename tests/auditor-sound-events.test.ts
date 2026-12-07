import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSoundTagEvent } from "../src/transcripts/auditor-sse-source.ts";

test("accepts a well-formed sound tag event", () => {
  const ev = { event: "start", tag: "Taputusta", label: "[Taputusta]", at: "2026-12-06T12:00:01.000Z" };
  assert.deepEqual(parseSoundTagEvent(ev), ev);
});

test("rejects unknown kinds, bad times and oversized fields", () => {
  const at = "2026-12-06T12:00:01.000Z";
  assert.equal(parseSoundTagEvent({ event: "pause", tag: "Urut", label: "[Urut]", at }), null);
  assert.equal(parseSoundTagEvent({ event: "end", tag: "Urut", label: "[Urut]", at: "not a time" }), null);
  assert.equal(parseSoundTagEvent({ event: "end", tag: "x".repeat(41), label: "[x]", at }), null);
  assert.equal(parseSoundTagEvent(null), null);
  assert.equal(parseSoundTagEvent("text"), null);
});
