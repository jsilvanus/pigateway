import assert from "node:assert/strict";
import test from "node:test";
import { CaptionSendWatch, FAILURES_IN_A_ROW, NO_ACCEPTED_MS, type CaptionSendInput } from "../src/youtube/caption-send-watch.js";
import { parseCaptionSend } from "../src/youtube/youtube-status.js";

const send = (over: Partial<CaptionSendInput> = {}): CaptionSendInput => ({
  accepted: 5, consecutiveFailures: 0, lastOkAt: 0, lastFailAt: null, lastStatusCode: 200, lastError: null, ...over,
});
const reading = (over: Partial<{ captionSend: CaptionSendInput | undefined; live: boolean; lastTranscriptAt: number | null }> = {}) => ({
  captionSend: send(), live: true, lastTranscriptAt: 0, ...over,
});

test("one failed try stays quiet, three in a row alert as rejected, and the next accepted caption clears it", () => {
  const w = new CaptionSendWatch();
  assert.equal(w.observe(0, reading()).state, "ok");
  assert.equal(w.observe(10_000, reading({ captionSend: send({ consecutiveFailures: 1, lastFailAt: 10_000 }), lastTranscriptAt: 10_000 })).state, "ok");
  const failing = w.observe(20_000, reading({ captionSend: send({ consecutiveFailures: FAILURES_IN_A_ROW, lastFailAt: 20_000, lastError: "YouTube answered HTTP 500" }), lastTranscriptAt: 20_000 }));
  assert.equal(failing.state, "failing");
  assert.equal(failing.reason, "rejected");
  assert.equal(failing.lastError, "YouTube answered HTTP 500");
  const back = w.observe(30_000, reading({ captionSend: send({ consecutiveFailures: 0, lastOkAt: 30_000 }), lastTranscriptAt: 30_000 }));
  assert.equal(back.state, "ok");
});

test("live with transcripts coming but no accepted caption for 120 s is failing", () => {
  const w = new CaptionSendWatch();
  let last = w.observe(0, reading({ captionSend: send({ lastOkAt: null }), lastTranscriptAt: 0 }));
  for (let t = 10_000; t < NO_ACCEPTED_MS; t += 10_000) {
    last = w.observe(t, reading({ captionSend: send({ lastOkAt: null }), lastTranscriptAt: t }));
    assert.equal(last.state, "ok", `not yet at ${t}`);
  }
  last = w.observe(NO_ACCEPTED_MS, reading({ captionSend: send({ lastOkAt: null }), lastTranscriptAt: NO_ACCEPTED_MS }));
  assert.equal(last.state, "failing");
  assert.equal(last.reason, "no_accepted_caption");
});

test("music without speech (no transcripts) never raises it, and a broadcast that is not live is waiting", () => {
  const w = new CaptionSendWatch();
  let r = w.observe(0, reading({ captionSend: send({ lastOkAt: null }), lastTranscriptAt: null }));
  for (let t = 10_000; t <= 600_000; t += 10_000) r = w.observe(t, reading({ captionSend: send({ lastOkAt: null }), lastTranscriptAt: null }));
  assert.equal(r.state, "ok");
  assert.equal(w.observe(700_000, reading({ live: false, captionSend: send({ consecutiveFailures: 9 }) })).state, "waiting");
});

test("no report from pitube reads as unknown", () => {
  assert.equal(new CaptionSendWatch().observe(0, reading({ captionSend: undefined })).state, "unknown");
});

test("the report from pitube is parsed leniently", () => {
  assert.equal(parseCaptionSend({ accepted: "x" }), undefined);
  const ok = parseCaptionSend({ accepted: 2, consecutiveFailures: 1, lastOkAt: 5, lastError: "x".repeat(400) });
  assert.equal(ok?.consecutiveFailures, 1);
  assert.ok(ok!.lastError!.length <= 160);
});
