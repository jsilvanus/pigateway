import assert from "node:assert/strict";
import test from "node:test";
import { PiVoiceActivityCoordinator, startBackoffMs } from "../src/pivoice/activity-coordinator.js";
import type { PiVoiceTelemetry } from "../src/pivoice/telemetry.js";

function telemetry(classification: PiVoiceTelemetry["classification"]): PiVoiceTelemetry {
  return {
    connected: true, stale: false, lastSeenAt: new Date().toISOString(), lastPollAt: null,
    sequence: 1, timestampMs: Date.now(), rmsDbfs: -30, peakDbfs: -10, classification,
    confidence: 90, capture: { state: "running", sampleFormat: "S16LE", channels: 1, sampleRateHz: 16000 },
    publisher: "publishing"
  };
}

test("gateway opens on activity and closes after a single idle timeout", async () => {
  const calls: Array<{ url: string; body: string }> = [];
  const coordinator = new PiVoiceActivityCoordinator({
    baseUrl: "http://pivoice:3106",
    token: "test-token",
    idleCloseSeconds: 1,
    fetchFn: async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("{}", { status: 200 });
    }
  });
  coordinator.observe(telemetry("speech"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(coordinator.getState().session, "open");
  coordinator.observe(telemetry("silence"));
  await new Promise((resolve) => setTimeout(resolve, 1150));
  assert.equal(coordinator.getState().session, "closed");
  assert.deepEqual(calls.map((call) => call.url), [
    "http://pivoice:3106/api/v1/activity/session/start",
    "http://pivoice:3106/api/v1/activity/session/stop"
  ]);
  assert.equal(JSON.parse(calls[0].body).trigger, "speech");
  assert.equal(JSON.parse(calls[1].body).reason, "idle-timeout");
});

test("zero idle timeout leaves an activity session open", async () => {
  const coordinator = new PiVoiceActivityCoordinator({
    baseUrl: "http://pivoice:3106", idleCloseSeconds: 0,
    fetchFn: async () => new Response("{}", { status: 200 })
  });
  coordinator.observe(telemetry("music"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  coordinator.observe(telemetry("silence"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(coordinator.getState().session, "open");
  await coordinator.close();
});


test("session opened after capture loss is immediately closed", async () => {
  let finishStart: ((response: Response) => void) | undefined;
  const calls: string[] = [];
  const coordinator = new PiVoiceActivityCoordinator({
    baseUrl: "http://pivoice:3106",
    idleCloseSeconds: 15,
    fetchFn: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/start")) {
        return await new Promise<Response>((resolve) => { finishStart = resolve; });
      }
      return new Response("{}", { status: 200 });
    }
  });
  coordinator.observe(telemetry("speech"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  coordinator.observe({
    ...telemetry("silence"),
    connected: false,
    stale: true,
    capture: { state: "stopped", sampleFormat: "S16LE", channels: 1, sampleRateHz: 16000 }
  });
  finishStart?.(new Response("{}", { status: 200 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(coordinator.getState().session, "closed");
  assert.deepEqual(calls, [
    "http://pivoice:3106/api/v1/activity/session/start",
    "http://pivoice:3106/api/v1/activity/session/stop"
  ]);
});

test("start backs off exponentially and honours Retry-After on 429", async () => {
  const calls: string[] = [];
  let status = 429;
  let retryAfter: string | null = "60";
  const coordinator = new PiVoiceActivityCoordinator({
    baseUrl: "http://pivoice:3106",
    idleCloseSeconds: 0,
    fetchFn: async (url) => {
      calls.push(String(url));
      const headers = retryAfter ? { "retry-after": retryAfter } : undefined;
      return new Response(JSON.stringify({ error: { code: "internal", message: "busy" } }), { status, headers });
    }
  });
  coordinator.observe(telemetry("speech"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  const first = coordinator.getState();
  assert.equal(first.session, "error");
  assert.match(first.lastError ?? "", /HTTP 429/);
  assert.ok(first.nextAttemptAt, "a retry is scheduled");
  // Telemetry keeps arriving, but no new start is sent before the Retry-After has passed.
  coordinator.observe(telemetry("speech"));
  coordinator.observe(telemetry("speech"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  status = 503;
  retryAfter = null;
  assert.equal(startBackoffMs(1), 5_000);
  assert.equal(startBackoffMs(2), 10_000);
  assert.equal(startBackoffMs(3), 20_000);
  assert.equal(startBackoffMs(20), 300_000, "capped");
  assert.equal(startBackoffMs(1, 60_000), 60_000, "Retry-After wins when longer");
  coordinator.close();
});
