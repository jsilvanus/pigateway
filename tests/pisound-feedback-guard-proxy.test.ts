import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerSoundRoutes } from "../src/pisound/pisound-routes.js";
import { PiSoundClient } from "../src/pisound/client.js";

const logger = Fastify({ logger: { level: "silent" } }).log;

test("feedback guard: GET forwards; PUT is LAN only and forwards the restatement", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new PiSoundClient({ baseUrl: "http://pisound.test", fetchFn, logger } as never);
  const app = Fastify({ logger: false });
  registerSoundRoutes(app, { client, authAllowedHosts: ["192.168.1.0/24"] });
  await app.ready();
  try {
    const get = await app.inject({ method: "GET", url: "/api/v1/feedback-guard", remoteAddress: "203.0.113.7" } as never);
    assert.equal(get.statusCode, 200);
    const remotePut = await app.inject({ method: "PUT", url: "/api/v1/feedback-guard", payload: { mode: "mute" }, remoteAddress: "203.0.113.7" } as never);
    assert.equal(remotePut.statusCode, 403);
    const lanPut = await app.inject({ method: "PUT", url: "/api/v1/feedback-guard", payload: { mode: "alert" }, remoteAddress: "192.168.1.20" } as never);
    assert.equal(lanPut.statusCode, 200);
    assert.deepEqual(calls.at(-1), { method: "PUT", path: "/api/v1/feedback-guard", body: { mode: "alert" } });
    assert.equal(calls.filter((c) => c.method === "PUT").length, 1);
  } finally {
    await app.close();
  }
});
