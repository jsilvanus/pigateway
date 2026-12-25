import assert from "node:assert/strict";
import test from "node:test";
import { FaultPoller, type TimerResult } from "../src/faults/fault-poller.js";

function fakeFetch(states: Record<string, string | "down">): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const id = url.match(/cameras\/([^/]+)\/health/)?.[1] ?? "";
    const state = states[id];
    if (state === undefined || state === "down") throw new Error("connection refused");
    return new Response(JSON.stringify({ state }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const failed = (runId: string, timerId = "caps"): TimerResult => ({
  timerId, timerName: "Captions", phase: "onStart", runId, result: "failed",
  finishedAt: "2026-12-25T09:00:00.000Z", reason: "upstream refused", oneTime: false,
});
const ok = (runId: string, timerId = "caps"): TimerResult => ({
  ...failed(runId, timerId), result: "ok", reason: undefined,
});

test("a frozen camera is a fault, and other camera states are not", async () => {
  const poller = new FaultPoller({
    cameraIds: ["cam1", "cam2"], picamApiUrl: "http://picam.local:3107",
    fetchFn: fakeFetch({ cam1: "frozen", cam2: "degraded" }),
  });
  const snap = await poller.poll();
  assert.deepEqual(snap.cameras, [{ id: "cam1", state: "frozen" }, { id: "cam2", state: "degraded" }]);
  assert.equal(snap.stale.cameras, false);
});

test("an unreachable picam reads as unknown and marks the camera states stale, not as a freeze", async () => {
  const poller = new FaultPoller({ cameraIds: ["cam1"], picamApiUrl: "http://picam.local", fetchFn: fakeFetch({ cam1: "down" }) });
  const snap = await poller.poll();
  assert.deepEqual(snap.cameras, [{ id: "cam1", state: "unknown" }]);
  assert.equal(snap.stale.cameras, true);
});

test("a failed run is kept by its run id even when a later run has already succeeded", async () => {
  let results: TimerResult[] = [failed("run-1")];
  const poller = new FaultPoller({ cameraIds: [], readTimerResults: async () => results });
  await poller.poll();
  results = [ok("run-2")];
  const snap = await poller.poll();
  assert.equal(snap.timers.latest[0].result, "ok");
  assert.deepEqual(snap.timers.failures.map((f) => f.runId), ["run-1"]);
});

test("a failure between two looks is still in the history, and a repeated read does not duplicate it", async () => {
  let results: TimerResult[] = [ok("run-0")];
  const poller = new FaultPoller({ cameraIds: [], readTimerResults: async () => results });
  await poller.poll();
  results = [failed("run-1")];
  await poller.poll();
  const snap = await poller.poll();
  assert.deepEqual(snap.timers.failures.map((f) => f.runId), ["run-1"]);
});

test("the history is bounded", async () => {
  let n = 0;
  const poller = new FaultPoller({ cameraIds: [], historyLimit: 3, readTimerResults: async () => [failed(`r${++n}`)] });
  for (let i = 0; i < 6; i++) await poller.poll();
  const snap = poller.snapshot();
  assert.deepEqual(snap.timers.failures.map((f) => f.runId), ["r4", "r5", "r6"]);
});

test("a timer read that fails marks timers stale and keeps the camera states", async () => {
  const poller = new FaultPoller({
    cameraIds: ["cam1"], picamApiUrl: "http://picam.local", fetchFn: fakeFetch({ cam1: "ok" }),
    readTimerResults: async () => { throw new Error("pitimer down"); },
  });
  const snap = await poller.poll();
  assert.equal(snap.stale.timers, true);
  assert.deepEqual(snap.cameras, [{ id: "cam1", state: "ok" }]);
});
