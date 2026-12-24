import { test } from "node:test";
import assert from "node:assert/strict";
import { parseYoutubeStatus, YoutubeStatusStore } from "../src/youtube/youtube-status.js";
import { buildBroadcastLine } from "../src/connections/connection-routes.js";

const now = Date.UTC(2026, 11, 24, 18, 0, 0);
const readiness = {
  state: "not_ready",
  id: "b1",
  title: "Jouluyön messu",
  startsAt: "2026-12-24T20:00:00.000Z",
  missing: ["no stream bound yet"],
  encoder: "not_sending"
};

test("status: a broadcast summary is kept when valid", () => {
  const parsed = parseYoutubeStatus({ state: "offline", checkedAt: now, ttlMs: 15000, broadcast: readiness });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.value.broadcast, readiness);
});

test("status: a broken broadcast summary is dropped, the status itself is kept", () => {
  const parsed = parseYoutubeStatus({ state: "live", checkedAt: now, ttlMs: 15000, broadcast: { state: "sideways" } });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.state, "live");
    assert.equal(parsed.value.broadcast, undefined);
  }
});

test("status: long text and unknown encoder values are cut or read as unknown", () => {
  const parsed = parseYoutubeStatus({
    state: "offline",
    checkedAt: now,
    ttlMs: 15000,
    broadcast: { ...readiness, title: "x".repeat(500), encoder: "on fire", missing: ["a".repeat(300), 7] }
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.broadcast?.title?.length, 200);
    assert.equal(parsed.value.broadcast?.encoder, "unknown");
    assert.deepEqual(parsed.value.broadcast?.missing, ["a".repeat(100)]);
  }
});

test("store: an expired reading loses its broadcast and reads as unknown", () => {
  let clock = now;
  const store = new YoutubeStatusStore({ now: () => clock });
  const parsed = parseYoutubeStatus({ state: "offline", checkedAt: now, ttlMs: 15000, broadcast: readiness });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  store.set(parsed.value);
  assert.equal(store.get().broadcast?.state, "not_ready");
  clock += 16000;
  const expired = store.get();
  assert.equal(expired.state, "unknown");
  assert.equal(expired.broadcast, undefined);
  store.stop();
});

test("line: nothing reported reads as unknown with no details", () => {
  assert.deepEqual(buildBroadcastLine(undefined), { state: "unknown", id: null, title: null, startsAt: null, missing: [], encoder: "unknown" });
});

test("line: a reported readiness passes through", () => {
  assert.equal(buildBroadcastLine(readiness as never).state, "not_ready");
});
