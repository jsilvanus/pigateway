import assert from "node:assert/strict";
import test from "node:test";
import { PiVoiceActivityCoordinator } from "../src/pivoice/activity-coordinator.js";
import type { PiVoiceTelemetry } from "../src/pivoice/telemetry.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function telemetry(classification: PiVoiceTelemetry["classification"]): PiVoiceTelemetry {
  return {
    connected: true, stale: false, lastSeenAt: new Date().toISOString(), lastPollAt: null,
    sequence: 1, timestampMs: Date.now(), rmsDbfs: -30, peakDbfs: -10, classification,
    confidence: 90, capture: { state: "running", sampleFormat: "S16LE", channels: 1, sampleRateHz: 16000 },
    publisher: "publishing"
  };
}

type Live = { running: boolean; sessionId: string | null } | "unreachable" | "malformed";

/** A scripted PiVoice: its status answers and start responses are set by the test; a successful start runs the new session. */
function harness(startResponses: Array<(() => Response) | null> = []) {
  const live: { value: Live } = { value: { running: false, sessionId: null } };
  const starts: string[] = [];
  const sessions: Array<string | null> = [];
  const logs: Array<Record<string, unknown>> = [];
  const logger = {
    info: (obj: Record<string, unknown>) => { logs.push(obj); },
    warn: (obj: Record<string, unknown>) => { logs.push(obj); }
  };
  const fetchFn = async (url: string | URL | Request) => {
    const path = String(url);
    if (path.endsWith("/api/v1/status")) {
      if (live.value === "unreachable") throw new TypeError("fetch failed");
      if (live.value === "malformed") return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ auditorLive: live.value }), { status: 200 });
    }
    if (path.endsWith("/api/v1/activity/session/start")) {
      starts.push(path);
      const next = startResponses.shift();
      if (next) return next();
      const sessionId = `s${starts.length}`;
      live.value = { running: true, sessionId };
      return new Response(JSON.stringify({ sessionId }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  const coordinator = new PiVoiceActivityCoordinator({
    baseUrl: "http://pivoice:3106",
    token: "test-token",
    idleCloseSeconds: 0,
    reconcileIntervalMs: 0,
    logger: logger as never,
    fetchFn: fetchFn as typeof fetch,
    onSession: (sessionId) => { sessions.push(sessionId); }
  });
  return { coordinator, live, starts, sessions, logs };
}

test("auditor restart mid-session: the record closes and reopens for the speech still active", async () => {
  const h = harness();
  h.coordinator.observe(telemetry("speech"));
  await wait(20);
  assert.equal(h.coordinator.getState().session, "open");
  assert.deepEqual(h.sessions, ["s1"]);

  await h.coordinator.reconcile();
  assert.deepEqual(h.sessions, ["s1"], "a healthy session is left alone");

  // The Auditor restarted and dropped s1; PiVoice reports no session.
  h.live.value = { running: false, sessionId: null };
  await h.coordinator.reconcile();
  await wait(20);
  assert.deepEqual(h.sessions, ["s1", null, "s2"]);
  assert.equal(h.coordinator.getState().session, "open");
  assert.equal(h.starts.length, 2);
  const heal = h.logs.find((entry) => entry.event === "pivoice_session_healed");
  assert.equal(heal?.action, "closed");
  assert.equal(heal?.previousSession, "s1");
  assert.equal(heal?.session, null, "the close step records no new session; the reopen is its own session open");
  await h.coordinator.close();
});

test("PiVoice unreachable (auditor away for a while): the record is left as it is", async () => {
  const h = harness();
  h.coordinator.observe(telemetry("speech"));
  await wait(20);

  h.live.value = "unreachable";
  await h.coordinator.reconcile();
  assert.equal(h.coordinator.getState().session, "open");
  assert.deepEqual(h.sessions, ["s1"]);

  // Still running as far as PiVoice knows, so nothing is healed.
  h.live.value = { running: true, sessionId: "s1" };
  await h.coordinator.reconcile();
  assert.deepEqual(h.sessions, ["s1"]);
  assert.equal(h.starts.length, 1);

  // Once PiVoice has noticed the session is gone, the record heals.
  h.live.value = { running: false, sessionId: null };
  await h.coordinator.reconcile();
  await wait(20);
  assert.deepEqual(h.sessions, ["s1", null, "s2"]);
  await h.coordinator.close();
});

test("a 429 at the restart waits for the Retry-After before the next start", async () => {
  const h = harness([
    null,
    () => new Response(JSON.stringify({ error: { code: "auditor_busy" } }), { status: 429, headers: { "retry-after": "30" } })
  ]);
  h.coordinator.observe(telemetry("speech"));
  await wait(20);
  h.live.value = { running: false, sessionId: null };
  await h.coordinator.reconcile();
  await wait(20);
  assert.equal(h.starts.length, 2);
  assert.equal(h.coordinator.getState().session, "error");
  assert.match(h.coordinator.getState().lastError ?? "", /HTTP 429/);

  // Still speech and still no session: the next check must not start again before Retry-After has passed.
  await h.coordinator.reconcile();
  await wait(20);
  assert.equal(h.starts.length, 2);
  const wait30 = Date.parse(h.coordinator.getState().nextAttemptAt ?? "") - Date.now();
  assert.ok(wait30 > 25_000 && wait30 <= 30_000, `next attempt about 30 s away, got ${wait30} ms`);
  await h.coordinator.close();
});

test("a session PiVoice runs that this record does not know is adopted, not duplicated", async () => {
  const h = harness();
  h.live.value = { running: true, sessionId: "s9" };
  await h.coordinator.reconcile();
  assert.equal(h.coordinator.getState().session, "open");
  assert.deepEqual(h.sessions, ["s9"]);
  assert.equal(h.starts.length, 0);
  const heal = h.logs.find((entry) => entry.event === "pivoice_session_healed");
  assert.equal(heal?.action, "adopted");
  await h.coordinator.close();
});

test("an answer without PiVoice's session view changes nothing", async () => {
  const h = harness();
  h.coordinator.observe(telemetry("speech"));
  await wait(20);
  h.live.value = "malformed";
  await h.coordinator.reconcile();
  assert.equal(h.coordinator.getState().session, "open");
  assert.deepEqual(h.sessions, ["s1"]);
  await h.coordinator.close();
});
