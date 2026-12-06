import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerSoundRoutes } from "../src/pisound/pisound-routes.js";
import { PiSoundClient } from "../src/pisound/client.js";
import { findUiRoute } from "../src/ui/ui-listener.js";

test("sound-routes returns 503 if client is not configured", async () => {
  const app = Fastify();
  const client = new PiSoundClient({});
  registerSoundRoutes(app, { client });

  const res = await app.inject({ method: "GET", url: "/api/v1/mixes" });
  assert.equal(res.statusCode, 503);
  const data = JSON.parse(res.body);
  assert.equal(data.error.code, "SOUND_NOT_CONFIGURED");
  await app.close();
});

test("sound-routes proxies GET mixes, mixId, profiles, sound status and POST volume/mute/channel/reset", async () => {
  const app = Fastify();
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const pathname = new URL(url).pathname;
    calls.push({ method: init?.method ?? "GET", path: pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });

    if (pathname === "/api/v1/mixes") {
      return new Response(JSON.stringify({ mixes: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mixes/sali") {
      return new Response(JSON.stringify({ mixId: "sali", channels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mixes/sali/master/volume") {
      return new Response(JSON.stringify({ ok: true, volumePercent: 75 }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mixes/sali/master/mute") {
      return new Response(JSON.stringify({ ok: true, muted: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mixes/sali/channels/ch1") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mixes/sali/channels/ch1/toggle") {
      return new Response(JSON.stringify({ ok: true, toggled: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/reset") {
      return new Response(JSON.stringify({ ok: true, reset: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/mics/ch1/solo") {
      return new Response(JSON.stringify({ ok: true, solo: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/profiles") {
      return new Response(JSON.stringify({ profiles: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (pathname === "/api/v1/status") {
      return new Response(JSON.stringify({ service: "pisound" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }

    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };

  const client = new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", token: "sound-token", fetchFn: fakeFetch });
  registerSoundRoutes(app, { client });

  const res1 = await app.inject({ method: "GET", url: "/api/v1/mixes" });
  assert.equal(res1.statusCode, 200);
  assert.deepEqual(JSON.parse(res1.body), { mixes: [] });

  const res2 = await app.inject({ method: "GET", url: "/api/v1/mixes/sali" });
  assert.equal(res2.statusCode, 200);

  const res3 = await app.inject({ method: "POST", url: "/api/v1/mixes/sali/master/volume", payload: { volumePercent: 75 } });
  assert.equal(res3.statusCode, 200);

  const res4 = await app.inject({ method: "POST", url: "/api/v1/reset" });
  assert.equal(res4.statusCode, 200);

  const res5 = await app.inject({ method: "POST", url: "/api/v1/mics/ch1/solo" });
  assert.equal(res5.statusCode, 200);

  const res6 = await app.inject({ method: "GET", url: "/api/v1/profiles" });
  assert.equal(res6.statusCode, 200);

  const res7 = await app.inject({ method: "GET", url: "/api/v1/sound/status" });
  assert.equal(res7.statusCode, 200);

  assert.equal(calls.length, 7);
  await app.close();
});

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function recordingFetch(answer: (method: string, path: string, body: unknown) => Response) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: pathname, body });
    return answer(method, pathname, body);
  };
  return { calls, fakeFetch };
}

test("sound-routes keeps pisound's 202 proposal and its status", async () => {
  const proposal = {
    ok: true,
    status: "pending",
    proposal: { changeId: "chg-1", restatement: "Set sali master to 60%", restatementHash: "h1", requiredConfirmations: 2, requiresDoubleConfirmation: true, zones: ["pa"] }
  };
  const { calls, fakeFetch } = recordingFetch(() => jsonReply(202, proposal));
  const app = Fastify();
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: fakeFetch }) });

  const res = await app.inject({ method: "POST", url: "/api/v1/mixes/sali/master/volume", payload: { volumePercent: 60 } });
  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.json(), proposal);
  assert.deepEqual(calls, [{ method: "POST", path: "/api/v1/mixes/sali/master/volume", body: { volumePercent: 60 } }]);
  await app.close();
});

test("sound-routes passes a 403 dsp_write_disabled refusal through unchanged", async () => {
  const { fakeFetch } = recordingFetch(() => jsonReply(403, { error: "dsp_write_disabled" }));
  const app = Fastify();
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: fakeFetch }) });

  const res = await app.inject({ method: "POST", url: "/api/v1/mics/ch1/mute", payload: { muted: true } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: "dsp_write_disabled" });
  await app.close();
});

test("sound-routes passes 409 and 410 from pisound through, and still answers 502 when pisound is unreachable", async () => {
  const { fakeFetch } = recordingFetch((_m, path) =>
    path.endsWith("/confirm") ? jsonReply(410, { error: "change_expired" }) : jsonReply(409, { error: "hard_gate_off", message: "hard off" })
  );
  const app = Fastify();
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: fakeFetch }) });

  const res409 = await app.inject({ method: "PUT", url: "/api/v1/agc/gate", payload: { mode: "bypass" } });
  assert.equal(res409.statusCode, 409);
  assert.deepEqual(res409.json(), { error: "hard_gate_off", message: "hard off" });

  const res410 = await app.inject({ method: "POST", url: "/api/v1/dsp/changes/chg-1/confirm", payload: { step: 1 } });
  assert.equal(res410.statusCode, 410);
  assert.deepEqual(res410.json(), { error: "change_expired" });
  await app.close();

  const down = Fastify();
  const failingFetch: typeof fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  registerSoundRoutes(down, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: failingFetch }) });
  const res502 = await down.inject({ method: "GET", url: "/api/v1/dsp/gate" });
  assert.equal(res502.statusCode, 502);
  assert.equal(res502.json().error.code, "UPSTREAM_UNAVAILABLE");
  await down.close();
});

test("sound-routes proxies the DSP and AGC gates and reads", async () => {
  const { calls, fakeFetch } = recordingFetch((method, path) => {
    if (path === "/api/v1/dsp/gate") return jsonReply(200, { hard: "confirm", soft: method === "PUT" ? "confirm" : "off", effective: "off" });
    if (path === "/api/v1/agc/gate") return jsonReply(200, { hard: "bypass", soft: "off", effective: "off" });
    return jsonReply(200, { path });
  });
  const app = Fastify();
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: fakeFetch }) });

  const getGate = await app.inject({ method: "GET", url: "/api/v1/dsp/gate" });
  assert.equal(getGate.statusCode, 200);
  assert.equal(getGate.json().soft, "off");

  const putGate = await app.inject({ method: "PUT", url: "/api/v1/dsp/gate", payload: { mode: "confirm" } });
  assert.equal(putGate.statusCode, 200);
  assert.equal(putGate.json().soft, "confirm");

  assert.equal((await app.inject({ method: "GET", url: "/api/v1/agc/gate" })).json().hard, "bypass");
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/agc/gate", payload: { mode: "off" } })).statusCode, 200);

  for (const path of ["/api/v1/dsp/changes", "/api/v1/dsp/router", "/api/v1/dsp/outputs", "/api/v1/dsp/sakasti", "/api/v1/dsp/inputs/video"]) {
    const res = await app.inject({ method: "GET", url: path });
    assert.equal(res.statusCode, 200, path);
    assert.deepEqual(res.json(), { path }, path);
  }

  assert.deepEqual(calls.filter((c) => c.method === "PUT"), [
    { method: "PUT", path: "/api/v1/dsp/gate", body: { mode: "confirm" } },
    { method: "PUT", path: "/api/v1/agc/gate", body: { mode: "off" } }
  ]);
  assert.equal(calls.length, 9);
  await app.close();
});

test("sound-routes proxies confirm with step and restatementHash, and rejects bad bodies before calling pisound", async () => {
  const { calls, fakeFetch } = recordingFetch(() => jsonReply(200, { ok: true, proposal: { changeId: "chg-1", status: "pending-step-2" } }));
  const app = Fastify();
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn: fakeFetch }) });

  const ok = await app.inject({
    method: "POST",
    url: "/api/v1/dsp/changes/chg-1/confirm",
    payload: { step: 1, restatementHash: "h1" }
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().proposal.status, "pending-step-2");
  assert.deepEqual(calls, [{ method: "POST", path: "/api/v1/dsp/changes/chg-1/confirm", body: { step: 1, restatementHash: "h1" } }]);

  const noStep = await app.inject({ method: "POST", url: "/api/v1/dsp/changes/chg-1/confirm", payload: { step: "1" } });
  assert.equal(noStep.statusCode, 400);
  const badHash = await app.inject({ method: "POST", url: "/api/v1/dsp/changes/chg-1/confirm", payload: { step: 2, restatementHash: 7 } });
  assert.equal(badHash.statusCode, 400);
  const badMode = await app.inject({ method: "PUT", url: "/api/v1/dsp/gate", payload: { mode: 1 } });
  assert.equal(badMode.statusCode, 400);
  const noMode = await app.inject({ method: "PUT", url: "/api/v1/agc/gate", payload: {} });
  assert.equal(noMode.statusCode, 400);
  assert.equal(calls.length, 1);
  await app.close();
});

test("the gate PUTs and confirm are setup-class on the UI listeners; reads follow the mixes treatment", () => {
  assert.equal(findUiRoute("PUT", "/api/v1/dsp/gate")?.setup, true);
  assert.equal(findUiRoute("PUT", "/api/v1/agc/gate")?.setup, true);
  assert.equal(findUiRoute("POST", "/api/v1/dsp/changes/chg-1/confirm")?.setup, true);
  assert.equal(findUiRoute("POST", "/api/v1/reset")?.setup, true);
  for (const [m, u] of [["GET", "/api/v1/dsp/gate"], ["GET", "/api/v1/agc/gate"], ["GET", "/api/v1/dsp/changes"], ["GET", "/api/v1/dsp/router"], ["GET", "/api/v1/dsp/outputs"], ["GET", "/api/v1/dsp/sakasti"], ["GET", "/api/v1/dsp/inputs/video"]] as const) {
    const rule = findUiRoute(m, u);
    assert.equal(rule?.module, "pisound", `${m} ${u}`);
    assert.equal(rule?.setup, undefined, `${m} ${u}`);
  }
});
