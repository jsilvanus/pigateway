import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createAccessGate } from "../src/access/gate.js";
import { levelAtLeast, levelFromTunnusUser, parseAccessEnforce, accessKeyEnvName } from "../src/access/levels.js";
import { requiredAccessFor } from "../src/access/route-levels.js";

const need = (method: string, url: string) => requiredAccessFor(method, url).level;

test("levels: order admin > setup > operate > content-creation > view", () => {
  assert.equal(levelAtLeast("admin", "setup"), true);
  assert.equal(levelAtLeast("setup", "operate"), true);
  assert.equal(levelAtLeast("operate", "content-creation"), true);
  assert.equal(levelAtLeast("content-creation", "view"), true);
  assert.equal(levelAtLeast("operate", "setup"), false);
  assert.equal(levelAtLeast("view", "content-creation"), false);
  assert.equal(levelAtLeast(undefined, "view"), false);
});

test("enforce flag: off by default, log and on accepted, anything else throws", () => {
  assert.equal(parseAccessEnforce(undefined), "off");
  assert.equal(parseAccessEnforce(""), "off");
  assert.equal(parseAccessEnforce("LOG"), "log");
  assert.equal(parseAccessEnforce("on"), "on");
  assert.throws(() => parseAccessEnforce("yes"));
});

test("key names follow <APP>_KEY_<LEVEL>", () => {
  assert.equal(accessKeyEnvName("operate"), "PIGATEWAY_KEY_OPERATE");
  assert.equal(accessKeyEnvName("content-creation"), "PIGATEWAY_KEY_CONTENT_CREATION");
});

test("Tunnus groups map to a level, highest first", () => {
  const base = { isAdmin: false, isSetup: false, isOperator: false, isCanvaOperate: false, canCanva: false, isViewer: false };
  assert.equal(levelFromTunnusUser({ ...base, isAdmin: true, isOperator: true }), "admin");
  assert.equal(levelFromTunnusUser({ ...base, isSetup: true, isOperator: true }), "setup");
  assert.equal(levelFromTunnusUser({ ...base, isOperator: true }), "operate");
  assert.equal(levelFromTunnusUser({ ...base, isCanvaOperate: true, canCanva: true }), "operate");
  assert.equal(levelFromTunnusUser({ ...base, canCanva: true }), "content-creation");
  assert.equal(levelFromTunnusUser({ ...base, isViewer: true }), "view");
  assert.equal(levelFromTunnusUser(base), undefined);
});

test("routes: reads are view, unlisted writes are admin, listed writes take their level", () => {
  assert.equal(need("GET", "/api/v1/status"), "view");
  assert.equal(need("GET", "/api/v1/cameras/cam1?x=1"), "view");
  assert.equal(need("POST", "/api/v1/some/new/write"), "admin");
  assert.equal(need("DELETE", "/api/v1/unknown"), "admin");
  assert.equal(need("POST", "/api/v1/rundown/next"), "operate");
  assert.equal(need("POST", "/api/v1/rundown/load"), "setup");
  assert.equal(need("POST", "/api/v1/rundown/fire/abc"), "operate");
  assert.equal(need("POST", "/api/v1/cameras/cam1/presets/2/save"), "setup");
  assert.equal(need("POST", "/api/v1/cameras/cam1/move"), "operate");
  assert.equal(need("POST", "/api/v1/pipgm/items/hymn"), "content-creation");
  assert.equal(need("PUT", "/api/v1/pipgm/publish"), "setup");
  assert.equal(need("POST", "/api/v1/pipgm/audio/speak"), "operate");
  assert.equal(need("PUT", "/api/v1/dsp/gate"), "setup");
  assert.equal(need("POST", "/api/v1/mics/3/mute"), "operate");
  assert.equal(need("GET", "/api/v1/notify/contacts"), "admin");
  assert.equal(need("POST", "/api/v1/notify/contacts"), "admin");
  assert.equal(need("POST", "/api/v1/notify"), "operate");
  assert.equal(need("POST", "/api/v1/tunnus/hook"), "self");
  assert.equal(need("OPTIONS", "/api/v1/status"), "self");
});

test("timers: create, edit and delete are setup; run and mute are operate", () => {
  assert.equal(need("POST", "/api/v1/timers"), "setup");
  assert.equal(need("PUT", "/api/v1/timers/t1"), "setup");
  assert.equal(need("DELETE", "/api/v1/timers/t1"), "setup");
  assert.equal(need("POST", "/api/v1/timers/t1/run"), "operate");
  assert.equal(need("POST", "/api/v1/timers/mute"), "operate");
});

function fakeRequest(method: string, url: string, headers: Record<string, string> = {}, ip = "10.9.9.9"): FastifyRequest {
  return { method, url, headers, ip } as unknown as FastifyRequest;
}

const operatorUser = { sub: "op", isAdmin: false, isOperator: true, isViewer: true, canCanva: false, isCanvaOperate: false, isSetup: false, groups: [] };
const verifier = {
  async verify(token: string) {
    if (token === "ey-operator") return operatorUser;
    if (token === "ey-viewer") return { ...operatorUser, sub: "v", isOperator: false, isViewer: true };
    throw new Error("bad token");
  }
};

test("gate: no token is 401, invalid token is 401, low level is 403, sufficient level passes", async () => {
  const gate = createAccessGate({ mode: "on", apiKey: "admin-key", levelKeys: { operate: "op-key" }, verifier });
  assert.equal((await gate.evaluate(fakeRequest("GET", "/api/v1/status"))).statusCode, 401);
  assert.equal((await gate.evaluate(fakeRequest("GET", "/api/v1/status", { authorization: "Bearer ey-bad" }))).statusCode, 401);
  assert.equal((await gate.evaluate(fakeRequest("GET", "/api/v1/status", { authorization: "Bearer ey-viewer" }))).allow, true);
  const viewerSetup = await gate.evaluate(fakeRequest("POST", "/api/v1/timers", { authorization: "Bearer ey-viewer" }));
  assert.equal(viewerSetup.statusCode, 403);
  assert.equal(viewerSetup.need, "setup");
  const opTimer = await gate.evaluate(fakeRequest("POST", "/api/v1/timers/t1/run", { authorization: "Bearer ey-operator" }));
  assert.equal(opTimer.allow, true);
  const opSetup = await gate.evaluate(fakeRequest("POST", "/api/v1/timers", { authorization: "Bearer ey-operator" }));
  assert.equal(opSetup.statusCode, 403);
});

test("gate: API key is admin, a level key only its level, and self-checked routes pass", async () => {
  const gate = createAccessGate({ mode: "on", apiKey: "admin-key", levelKeys: { operate: "op-key" } });
  assert.equal((await gate.evaluate(fakeRequest("POST", "/api/v1/dsp/gate", { "x-api-key": "admin-key" }))).allow, true);
  assert.equal((await gate.evaluate(fakeRequest("POST", "/api/v1/mics/1/mute", { authorization: "Bearer op-key" }))).allow, true);
  assert.equal((await gate.evaluate(fakeRequest("PUT", "/api/v1/dsp/gate", { authorization: "Bearer op-key" }))).statusCode, 403);
  assert.equal((await gate.evaluate(fakeRequest("POST", "/api/v1/tunnus/hook"))).allow, true);
});

test("gate: an allowed host passes as before (operator PC bypass stays)", async () => {
  const gate = createAccessGate({ mode: "on", allowedHosts: ["10.9.9.*"], verifier });
  assert.equal((await gate.evaluate(fakeRequest("POST", "/api/v1/dsp/gate", {}, "10.9.9.7"))).allow, true);
  assert.equal((await gate.evaluate(fakeRequest("POST", "/api/v1/dsp/gate", {}, "10.1.1.7"))).statusCode, 401);
});

test("buildApp: mode off serves unauthenticated reads as before", async () => {
  const app = buildApp(loadConfig({ PIGATEWAY_API_KEY: "k" }));
  const res = await app.inject({ method: "GET", url: "/api/v1/status" });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test("buildApp: mode on refuses an unauthenticated read with 401, the admin key passes", async () => {
  const app = buildApp(loadConfig({ PIGATEWAY_API_KEY: "k", PIGATEWAY_ACCESS_ENFORCE: "on" }));
  const refused = await app.inject({ method: "GET", url: "/api/v1/status" });
  assert.equal(refused.statusCode, 401);
  const ok = await app.inject({ method: "GET", url: "/api/v1/status", headers: { "x-api-key": "k" } });
  assert.equal(ok.statusCode, 200);
  await app.close();
});

test("buildApp: mode log serves the request it would refuse", async () => {
  const app = buildApp(loadConfig({ PIGATEWAY_ACCESS_ENFORCE: "log" }));
  const res = await app.inject({ method: "GET", url: "/api/v1/status" });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test("outbound: pisound gets the key for the caller's level, the legacy token without one", async () => {
  const { setCallerContext } = await import("../src/access/context.js");
  const { PiSoundClient } = await import("../src/pisound/client.js");
  const seen: Array<Record<string, string>> = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = new PiSoundClient({
    baseUrl: "http://pisound.test",
    token: "legacy",
    levelKeys: { operate: "pisound-operate" },
    fetchFn
  });
  setCallerContext({ level: "operate", via: "tunnus" });
  await client.requestWithStatus("POST", "/api/v1/mics/1/mute", {}, 1000, { role: "admin" });
  assert.equal(seen[0]?.authorization, "Bearer pisound-operate");
  assert.equal(seen[0]?.["x-pisound-role"], undefined);
  setCallerContext({ level: "view", via: "tunnus" });
  await client.requestWithStatus("GET", "/api/v1/mixes", undefined, 1000);
  assert.equal(seen[1]?.authorization, "Bearer legacy");
  setCallerContext(null);
  await client.requestWithStatus("POST", "/api/v1/reset", undefined, 1000, { role: "admin" });
  assert.equal(seen[2]?.authorization, "Bearer legacy");
  assert.equal(seen[2]?.["x-pisound-role"], "admin");
});

test("every registered /api/v1 route has a declared level (reads included)", async () => {
  const app = buildApp(loadConfig({}));
  await app.ready();
  const table = (app as unknown as { routeTable: Set<string> }).routeTable;
  const undeclared: string[] = [];
  for (const key of table) {
    const [method, raw] = key.split(" ");
    if (!method || !raw || !raw.startsWith("/api/v1/") || raw.includes("*")) continue;
    const concrete = raw.replace(/\{[^}]+\}/g, "x");
    if (requiredAccessFor(method, concrete).source !== "rule") undeclared.push(`${method} ${raw}`);
  }
  await app.close();
  assert.deepEqual(undeclared, [], "declare these in src/access/route-levels.ts");
});

test("timer stopgap: create and edit only, and only when called", async () => {
  const { isTimerEditStopgap } = await import("../src/ui/ui-listener.js");
  assert.equal(isTimerEditStopgap("POST", "/api/v1/timers"), true);
  assert.equal(isTimerEditStopgap("PUT", "/api/v1/timers/t1"), true);
  assert.equal(isTimerEditStopgap("POST", "/api/v1/timers/t1/run"), false);
  assert.equal(isTimerEditStopgap("POST", "/api/v1/timers/mute"), false);
});

test("actor map: random ID per subject, stable, no name in it", async () => {
  const { createActorMap } = await import("../src/access/actor-map.js");
  const map = createActorMap();
  const a = map.idFor("subject-a");
  assert.match(a, /^act_[0-9a-f]{12}$/);
  assert.equal(map.idFor("subject-a"), a);
  assert.notEqual(map.idFor("subject-b"), a);
});

test("outbound: pitimer gets its level key and x-pi-actor only for a person with a level", async () => {
  const { setCallerContext } = await import("../src/access/context.js");
  const { PiTimerClient } = await import("../src/timer/client.js");
  const seen: Array<Record<string, string>> = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = new PiTimerClient({ baseUrl: "http://pitimer.test", token: "legacy", levelKeys: { operate: "timer-operate" }, fetchFn });
  setCallerContext({ level: "operate", via: "tunnus", actor: "act_0123456789ab" });
  await client.request("POST", "/api/v1/timers/t1/run", {});
  assert.equal(seen[0]?.authorization, "Bearer timer-operate");
  assert.equal(seen[0]?.["x-pi-actor"], "act_0123456789ab");
  setCallerContext({ level: "view", via: "tunnus", actor: "act_x" });
  await client.request("GET", "/api/v1/timers");
  assert.equal(seen[1]?.authorization, "Bearer legacy");
  assert.equal(seen[1]?.["x-pi-actor"], undefined);
  setCallerContext(null);
});

test("outbound: every downstream app reads its own PIGATEWAY_<APP>_KEY_<LEVEL>, and the designer name maps to its env prefix", async () => {
  const { levelKeysFromEnv, appEnvPrefix, outboundAuth } = await import("../src/access/outbound.js");
  const { setCallerContext } = await import("../src/access/context.js");
  assert.equal(appEnvPrefix("pirundown-designer"), "PIRUNDOWN_DESIGNER");
  const keys = levelKeysFromEnv({ PIGATEWAY_PIRUNDOWN_DESIGNER_KEY_OPERATE: "d-op", PIGATEWAY_PISOUND_KEY_SETUP: "s-setup" } as NodeJS.ProcessEnv, "pirundown-designer");
  assert.deepEqual(keys, { operate: "d-op" });
  setCallerContext({ level: "operate", via: "key" });
  assert.deepEqual(outboundAuth("legacy", keys), { authorization: "Bearer d-op" });
  setCallerContext({ level: "view", via: "key" });
  assert.deepEqual(outboundAuth("legacy", keys, true), { authorization: "Bearer legacy", "x-api-key": "legacy" });
  setCallerContext(null);
  assert.deepEqual(outboundAuth(undefined, keys), {});
});
