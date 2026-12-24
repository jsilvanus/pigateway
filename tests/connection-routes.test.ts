import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConnections } from "../src/connections/connection-routes.js";

test("connections: connected, off and unknown come from the states already held", () => {
  const items = buildConnections({
    atem: () => ({ configured: true, connected: false }),
    encoder: () => ({ configured: true, connected: true }),
    soundweb: () => ({ connected: false, lastSeenAt: "2026-12-24T20:00:00.000Z" }),
    pivoice: () => ({ connected: true, lastSeenAt: "2026-12-24T20:30:00.000Z" }),
    auditor: () => ({ configured: true, connected: true, lastEventAt: null }),
    youtube: () => ({ state: "live" }),
    cameras: () => [
      { id: "cam1", connection: "connected" },
      { id: "cam2", connection: "disconnected" }
    ]
  });
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.equal(by["atem"]!.state, "off");
  assert.equal(by["encoder"]!.state, "connected");
  assert.equal(by["soundweb"]!.state, "off");
  assert.equal(by["soundweb"]!.lastSeenAt, "2026-12-24T20:00:00.000Z");
  assert.equal(by["cam1"]!.state, "connected");
  assert.equal(by["cam2"]!.state, "off");
  assert.equal(by["pivoice"]!.state, "connected");
  assert.equal(by["auditor"]!.state, "connected");
  assert.equal(by["youtube"]!.state, "connected");
});

test("connections: a missing or failing source reads as unknown, never as connected", () => {
  const items = buildConnections({
    atem: () => undefined,
    encoder: () => {
      throw new Error("boom");
    },
    soundweb: () => ({ connected: true }),
    pivoice: () => ({ connected: true }),
    auditor: () => ({ connected: true }),
    youtube: () => undefined,
    cameras: () => []
  });
  const by = Object.fromEntries(items.map((i) => [i.id, i.state]));
  assert.equal(by["atem"], "unknown");
  assert.equal(by["encoder"], "unknown");
  assert.equal(by["cam1"], "unknown");
  assert.equal(by["youtube"], "unknown");
  assert.equal(items.length, 8);
});
