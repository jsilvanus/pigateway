import assert from "node:assert/strict";
import test from "node:test";
import { CaptionWatch, GRACE_MS, type CaptionWatchInput } from "../src/transcripts/caption-watch.js";

const base: CaptionWatchInput = { configured: true, sessionOpen: true, speechNow: false, streamConnected: true, lastTranscriptAt: null };

test("music without speech never raises captions, even with the stream down for minutes", () => {
  const w = new CaptionWatch();
  let t = 0;
  for (let i = 0; i < 40; i++, t += 10_000) {
    const r = w.observe(t, { ...base, streamConnected: false });
    assert.equal(r.state, "waiting");
  }
});

test("a quiet church with the session closed on purpose is waiting, not failing", () => {
  const w = new CaptionWatch();
  assert.equal(w.observe(0, { ...base, sessionOpen: false, streamConnected: false }).state, "waiting");
  assert.equal(w.observe(900_000, { ...base, sessionOpen: false, streamConnected: false }).state, "waiting");
});

test("the 900 s idle close after speech ended is waiting, not failing", () => {
  const w = new CaptionWatch();
  w.observe(0, { ...base, speechNow: true, lastTranscriptAt: 0 });
  assert.equal(w.observe(60_000, { ...base, sessionOpen: false, streamConnected: false }).state, "waiting");
});

test("speech with the stream down is ok during the grace, then failing as stream_down", () => {
  const w = new CaptionWatch();
  w.observe(0, { ...base, speechNow: true, lastTranscriptAt: 0 });
  assert.equal(w.observe(10_000, { ...base, speechNow: true, streamConnected: false }).state, "ok");
  const later = w.observe(10_000 + GRACE_MS, { ...base, speechNow: true, streamConnected: false });
  assert.equal(later.state, "failing");
  assert.equal(later.reason, "stream_down");
});

test("after an Auditor restart the reconnect gets the grace before it counts as failing", () => {
  const w = new CaptionWatch();
  // speech runs every 10 s; the stream is down from 20 s to 30 s, then up with no transcript yet
  let last: ReturnType<CaptionWatch["observe"]> | null = null;
  for (let t = 0; t <= 30_000 + GRACE_MS - 10_000; t += 10_000) {
    const up = t < 20_000 || t >= 30_000;
    last = w.observe(t, { ...base, speechNow: true, streamConnected: up, lastTranscriptAt: t < 10_000 ? 0 : null });
    if (t < 30_000 + GRACE_MS - 10_000) assert.notEqual(last.state, "failing", `not yet at t=${t}`);
  }
  assert.equal(last!.state, "ok");
  const late = w.observe(30_000 + GRACE_MS, { ...base, speechNow: true, lastTranscriptAt: null });
  assert.equal(late.state, "failing");
  assert.equal(late.reason, "no_transcripts");
});

test("connected with speech but no transcripts for the grace is failing, and transcripts clear it", () => {
  const w = new CaptionWatch();
  for (let t = 0; t < GRACE_MS; t += 10_000) w.observe(t, { ...base, speechNow: true, lastTranscriptAt: null });
  assert.equal(w.observe(GRACE_MS, { ...base, speechNow: true, lastTranscriptAt: null }).state, "failing");
  const back = w.observe(GRACE_MS + 5_000, { ...base, speechNow: true, lastTranscriptAt: GRACE_MS + 4_000 });
  assert.equal(back.state, "ok");
  assert.equal(back.reason, null);
});

test("speech with transcripts flowing stays ok", () => {
  const w = new CaptionWatch();
  for (let t = 0; t <= 300_000; t += 10_000) {
    const r = w.observe(t, { ...base, speechNow: true, lastTranscriptAt: t - 2_000 });
    assert.equal(r.state, "ok");
  }
});

test("speech that stopped for more than the speech window is waiting, even if the stream is down", () => {
  const w = new CaptionWatch();
  w.observe(0, { ...base, speechNow: true, lastTranscriptAt: 0 });
  assert.equal(w.observe(120_000, { ...base, speechNow: false, streamConnected: false }).state, "waiting");
});

test("without a configured Auditor the state is unknown", () => {
  assert.equal(new CaptionWatch().observe(0, { ...base, configured: false }).state, "unknown");
});
