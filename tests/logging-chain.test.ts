import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { callChain } from "../src/logging/logging-routes.js";
import { TimingLog } from "../src/timing-log.js";
import { TranscriptHub } from "../src/transcripts/transcript-hub.js";
import { SoundMusicTracker } from "../src/pivoice/music-tracker.js";

function fakeFetch(handlers: Record<string, (init: RequestInit) => Response | Promise<Response>>) {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ url, method, auth: headers.get("authorization") });
    const key = Object.keys(handlers).find((k) => url.startsWith(k));
    if (!key) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.9"), { name: "FetchError" });
    return handlers[key]!(init ?? {});
  }) as typeof fetch;
  return { fn, calls };
}

describe("chain fan-out", () => {
  it("asks each app with its own token and reports one down app as an error without the URL", async () => {
    const { fn, calls } = fakeFetch({
      "http://pivoice.test": () => Response.json({ timing: true, until: null }),
    });
    const out = await callChain(
      [
        { app: "pivoice", url: "http://pivoice.test", token: "pv-token" },
        { app: "pitube", url: "http://10.0.0.9:3500", token: "pt" },
      ],
      "PUT",
      { timing: true },
      fn,
      500
    );
    assert.deepEqual(out.pivoice, { timing: true, until: null });
    assert.equal(out.pitube!.error, "unreachable");
    assert.ok(!JSON.stringify(out).includes("10.0.0.9"), "no address in the answer");
    assert.equal(calls[0]!.auth, "Bearer pv-token");
    const unset = await callChain([{ app: "pitube", url: undefined }], "GET", undefined, fn, 500);
    assert.deepEqual(unset.pitube, { error: "not configured" });
    assert.equal(calls[0]!.method, "PUT");
    assert.match(calls[0]!.url, /\/api\/v1\/logging$/);
  });

  it("reports HTTP errors", async () => {
    const { fn } = fakeFetch({ "http://pivoice.test": () => new Response("no", { status: 503 }) });
    const out = await callChain([{ app: "pivoice", url: "http://pivoice.test" }], "GET", undefined, fn, 500);
    assert.deepEqual(out.pivoice, { error: "HTTP 503" });
  });
});

describe("transcript_in timing and auditorSeq", () => {
  it("carries the auditor sequence and logs the raw wall times without text", () => {
    const lines: string[] = [];
    const timing = new TimingLog({ app: "pigateway", enabled: true, write: (l) => lines.push(l), now: () => 1_000_000 });
    const hub = new TranscriptHub({ now: () => 1_000_000, epoch: "e1", timing });
    const wire = { sequence: 7, text: "Salainen lause", language: "fi", wall_start: new Date(999_000).toISOString(), wall_end: new Date(999_900).toISOString() };
    const res = hub.ingest("sess", [wire, wire], "sse");
    assert.equal(res.accepted[0]!.auditorSeq, 7);
    const recs = timing.records();
    assert.equal(recs[0]!.stage, "transcript_in");
    assert.equal(recs[0]!.via, "sse");
    assert.equal(recs[0]!.accepted, true);
    assert.equal(recs[0]!.gatewaySeq, 1);
    assert.equal(recs[0]!.auditorSeq, 7);
    assert.equal(recs[1]!.accepted, false);
    assert.equal(recs[1]!.rejectReason, "duplicate");
    assert.equal(recs[0]!.wallStart, new Date(999_000).toISOString());
    assert.ok(!lines.join("\n").includes("Salainen"));
  });

  it("transcripts without a sequence get auditorSeq null", () => {
    const hub = new TranscriptHub({ now: () => 1_000_000, epoch: "e1" });
    const res = hub.ingest("s", [{ text: "a", wall_start: new Date(999_000).toISOString() }]);
    assert.equal(res.accepted[0]!.auditorSeq, null);
  });
});

describe("sound music tracker", () => {
  function tracker(debounceMs = 100) {
    let now = 10_000;
    const emitted: unknown[] = [];
    const t = new SoundMusicTracker({ emit: (e) => emitted.push(e), debounceMs, now: () => now });
    const obs = (classification: string, ts: number, extra: Partial<{ connected: boolean; stale: boolean }> = {}) => ({
      connected: true,
      stale: false,
      classification,
      confidence: 0.9,
      timestampMs: ts,
      ...extra,
    });
    return { t, emitted, obs, advance: (ms: number) => (now += ms) };
  }

  it("emits start after the label has held for the debounce, with the first observation time", () => {
    const { t, emitted, obs, advance } = tracker(100);
    t.observe(obs("music", 5000));
    advance(50);
    t.observe(obs("music", 5050));
    assert.equal(emitted.length, 0);
    advance(60);
    t.observe(obs("music", 5110));
    assert.deepEqual(emitted, [{ state: "start", at: 5000, confidence: 0.9 }]);
    assert.equal(t.active, true);
  });

  it("a short blip of music is not sent; a stale signal ends music", () => {
    const { t, emitted, obs, advance } = tracker(100);
    t.observe(obs("music", 1000));
    advance(10);
    t.observe(obs("speech", 1010));
    advance(200);
    t.observe(obs("speech", 1210));
    assert.equal(emitted.length, 0);
    t.observe(obs("music", 2000));
    advance(200);
    t.observe(obs("music", 2200));
    advance(200);
    t.observe(obs("music", 2400, { stale: true }));
    advance(200);
    t.observe(obs("music", 2600, { stale: true }));
    assert.deepEqual((emitted as Array<{ state: string }>).map((e) => e.state), ["start", "end"]);
  });
});
