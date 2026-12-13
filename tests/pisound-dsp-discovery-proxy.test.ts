import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { registerSoundRoutes } from "../src/pisound/pisound-routes.js";
import { PiSoundClient } from "../src/pisound/client.js";
import { UI_ADMIN_HEADER, UI_FORWARD_HEADER, UI_FORWARD_TOKEN, UI_ROLE_HEADER } from "../src/pisound/dsp-caller.js";
import { createUiForward } from "../src/ui/ui-setup.js";
import { buildUiListener, createOpenAuth, createPinAuth, findUiRoute, type UiAuthAdapter, type UiRouteRule } from "../src/ui/ui-listener.js";
import type { AppConfig } from "../src/config.js";

const logger = Fastify({ logger: { level: "silent" } }).log;
const LAN = "192.168.1.20";
const REMOTE = "203.0.113.7";
const LAN_LIST = ["192.168.1.0/24"];

const DISCOVERY_READS = ["/api/v1/dsp/catalog", "/api/v1/dsp/catalog/o260.p300", "/api/v1/dsp/drift", "/api/v1/dsp/sweep/job-1", "/api/v1/dsp/watch"];
const DISCOVERY_WRITES: Array<[string, string]> = [
  ["PUT", "/api/v1/dsp/watch"],
  ["PATCH", "/api/v1/dsp/watch/o260.p300"],
  ["POST", "/api/v1/dsp/sweep"],
  ["POST", "/api/v1/dsp/points/o260.p300"]
];

function jsonReply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface Upstream {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Fake pisound: records every call with its headers, answers 200 with the path. */
function fakePisound() {
  const calls: Upstream[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    calls.push({
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname + new URL(String(input)).search,
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    });
    return jsonReply(200, { ok: true });
  };
  return { calls, fetchFn };
}

/**
 * The gateway with the sound routes. `x-test-admin: 1` stands in for the OIDC check the real auth hook does
 * (it sets request.user with isAdmin for a verified picontrol-admin token); tests never send a real token.
 */
function gateway(fetchFn: typeof fetch): FastifyInstance {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    if (request.headers["x-test-admin"] === "1") (request as unknown as { user: { isAdmin: boolean } }).user = { isAdmin: true };
  });
  registerSoundRoutes(app, { client: new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn }), authAllowedHosts: LAN_LIST });
  return app;
}

async function call(app: FastifyInstance, method: string, url: string, opts: { ip: string; headers?: Record<string, string>; payload?: unknown }) {
  return app.inject({
    method: method as "GET",
    url,
    remoteAddress: opts.ip,
    headers: opts.headers,
    ...(opts.payload !== undefined ? { payload: opts.payload as object } : {})
  });
}

test("UI allowlist: DSP discovery reads are open on every listener; writes are setup-class (LAN only)", () => {
  for (const url of DISCOVERY_READS) {
    const rule = findUiRoute("GET", url);
    assert.equal(rule?.module, "pisound", url);
    assert.equal(rule?.setup, undefined, `${url} is a read and must not be setup-class`);
  }
  for (const [method, url] of DISCOVERY_WRITES) {
    const rule = findUiRoute(method, url);
    assert.equal(rule?.module, "pisound", `${method} ${url}`);
    assert.equal(rule?.setup, true, `${method} ${url} must be LAN only`);
  }
});

test("UI relay: reads reach the forward, writes are refused before the forward runs", async () => {
  const calls: string[] = [];
  const app = buildUiListener({
    role: "relay",
    auth: createOpenAuth(),
    forward: async (_rule: UiRouteRule, req) => {
      calls.push(`${req.method} ${req.url}`);
      return { statusCode: 200, contentType: "application/json", body: "{}" };
    },
    logger
  });
  for (const url of DISCOVERY_READS) assert.equal((await app.inject({ method: "GET", url })).statusCode, 200, url);
  for (const [method, url] of DISCOVERY_WRITES) {
    const res = await app.inject({ method: method as "POST", url, payload: { a: 1 } });
    assert.equal(res.statusCode, 403, `${method} ${url} on the relay`);
    assert.equal(res.json().error.code, "SETUP_NOT_ON_THIS_LISTENER");
  }
  assert.equal(calls.length, DISCOVERY_READS.length, "no write reached the forward from the relay");
  await app.close();
});

test("UI forward: an OIDC admin on the LAN is marked admin; a PIN session and the relay are not", async () => {
  const seen: Array<{ role?: string; admin?: boolean }> = [];
  const forward = async (_rule: UiRouteRule, req: { role?: "lan" | "relay" | "viewer"; admin?: boolean }) => {
    seen.push({ role: req.role, admin: req.admin });
    return { statusCode: 200, contentType: "application/json", body: "{}" };
  };
  const adminOn = (): UiAuthAdapter => ({
    ...createOpenAuth(),
    authenticate: (_r, listenerRole) => ({ role: listenerRole, user: { isAdmin: true } as never })
  });
  const lan = buildUiListener({ role: "lan", auth: adminOn(), forward, logger });
  await lan.inject({ method: "PATCH", url: "/api/v1/dsp/watch/o260.p300", payload: { visible: true } });
  const relay = buildUiListener({ role: "relay", auth: adminOn(), forward, logger });
  await relay.inject({ method: "GET", url: "/api/v1/dsp/watch" });
  const pin = buildUiListener({ role: "lan", auth: createPinAuth({ pin: "123456", failDelayMs: 0 }), forward, logger });
  const login = await pin.inject({ method: "POST", url: "/ui/api/login", payload: { pin: "123456" } });
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  await pin.inject({ method: "PUT", url: "/api/v1/dsp/watch", headers: { cookie }, payload: { entries: [] } });

  assert.deepEqual(seen, [
    { role: "lan", admin: true },
    { role: "relay", admin: false },
    { role: "lan", admin: false }
  ]);
  await lan.close();
  await relay.close();
  await pin.close();
});

test("ui forward headers: the secret and role go only from the gateway; admin only when the flag is set", async () => {
  let sent: { headers?: Record<string, string> } = {};
  const fakeApp = {
    inject: async (opts: { headers?: Record<string, string> }) => {
      sent = opts;
      return { statusCode: 200, headers: {}, rawPayload: Buffer.from("{}") };
    }
  } as unknown as FastifyInstance;
  const forward = createUiForward(fakeApp, {} as AppConfig);
  const rule = findUiRoute("PUT", "/api/v1/dsp/watch") as UiRouteRule;

  await forward(rule, { method: "PUT", url: "/api/v1/dsp/watch", body: {}, role: "lan", admin: true });
  assert.equal(sent.headers?.[UI_FORWARD_HEADER], UI_FORWARD_TOKEN);
  assert.equal(sent.headers?.[UI_ROLE_HEADER], "lan");
  assert.equal(sent.headers?.[UI_ADMIN_HEADER], "1");

  await forward(rule, { method: "PUT", url: "/api/v1/dsp/watch", body: {}, role: "lan" });
  assert.equal(sent.headers?.[UI_ADMIN_HEADER], undefined, "no admin header without the admin flag");
  assert.equal(UI_FORWARD_TOKEN.length, 64, "secret is 256 bits, hex");
});

test("client: x-pisound-role is sent only when the caller asks for the admin role", async () => {
  const { calls, fetchFn } = fakePisound();
  const client = new PiSoundClient({ baseUrl: "http://127.0.0.1:3105", fetchFn });
  await client.setDspWatch({ entries: [] }, {});
  await client.setDspWatch({ entries: [] }, { role: "admin" });
  assert.equal(calls[0]?.headers["x-pisound-role"], undefined);
  assert.equal(calls[1]?.headers["x-pisound-role"], "admin");
});

test("gateway: discovery reads go through with no role header, from anywhere", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  for (const url of DISCOVERY_READS) {
    const res = await call(app, "GET", url, { ip: REMOTE, headers: { "x-pisound-role": "admin", "x-test-admin": "1" } });
    assert.equal(res.statusCode, 200, url);
  }
  assert.equal(calls.length, DISCOVERY_READS.length);
  for (const c of calls) assert.equal(c.headers["x-pisound-role"], undefined, `${c.path} must not carry a role`);
  assert.equal(calls[0]?.path, "/api/v1/dsp/catalog");
  await app.close();
});

test("gateway: a client-sent x-pisound-role is never forwarded, even from a LAN admin without a role", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  // LAN, but not an admin: the spoofed header must not reach pisound.
  const lanUser = await call(app, "PUT", "/api/v1/dsp/watch", { ip: LAN, headers: { "x-pisound-role": "admin" }, payload: { entries: [] } });
  assert.equal(lanUser.statusCode, 200);
  assert.equal(calls[0]?.headers["x-pisound-role"], undefined);
  // Remote admin: refused at the gateway, nothing sent.
  const remote = await call(app, "PUT", "/api/v1/dsp/watch", { ip: REMOTE, headers: { "x-pisound-role": "admin", "x-test-admin": "1" }, payload: { entries: [] } });
  assert.equal(remote.statusCode, 403);
  assert.equal(calls.length, 1, "the remote write was not sent");
  await app.close();
});

test("gateway: writes are LAN only; a verified LAN admin is the only caller that sends the admin role", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  for (const [method, url] of DISCOVERY_WRITES) {
    const payload = { entries: [], value: 1 };
    const remote = await call(app, method, url, { ip: REMOTE, headers: { "x-test-admin": "1" }, payload });
    assert.equal(remote.statusCode, 403, `${method} ${url} from outside the LAN`);
    assert.equal(remote.json().error.code, "lan_only");
  }
  assert.equal(calls.length, 0, "no refused write reached pisound");

  for (const [method, url] of DISCOVERY_WRITES) {
    const lan = await call(app, method, url, { ip: LAN, payload: { value: 1 } });
    assert.equal(lan.statusCode, 200, `${method} ${url} from the LAN`);
  }
  const lanAdmin = await call(app, "PATCH", "/api/v1/dsp/watch/o260.p300", { ip: LAN, headers: { "x-test-admin": "1" }, payload: { editable: true } });
  assert.equal(lanAdmin.statusCode, 200);
  const last = calls[calls.length - 1];
  assert.equal(last?.path, "/api/v1/dsp/watch/o260.p300");
  assert.equal(last?.headers["x-pisound-role"], "admin");
  await app.close();
});

test("gateway: forged UI forward headers from outside do not make a call LAN or admin", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  const forged = { [UI_FORWARD_HEADER]: "guessed", [UI_ROLE_HEADER]: "lan", [UI_ADMIN_HEADER]: "1" };
  const remote = await call(app, "PUT", "/api/v1/dsp/watch", { ip: REMOTE, headers: forged, payload: { entries: [] } });
  assert.equal(remote.statusCode, 403, "forged headers do not open the LAN");
  const lan = await call(app, "PUT", "/api/v1/dsp/watch", { ip: LAN, headers: forged, payload: { entries: [] } });
  assert.equal(lan.statusCode, 200);
  assert.equal(calls[0]?.headers["x-pisound-role"], undefined, "forged admin header is not an admin");
  await app.close();
});

test("gateway: the real UI forward token is accepted and carries the listener role and admin", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  const viaUi = { [UI_FORWARD_HEADER]: UI_FORWARD_TOKEN, [UI_ROLE_HEADER]: "lan", [UI_ADMIN_HEADER]: "1" };
  const res = await call(app, "PATCH", "/api/v1/dsp/watch/o260.p300", { ip: "127.0.0.1", headers: viaUi, payload: { editable: true } });
  assert.equal(res.statusCode, 200);
  assert.equal(calls[0]?.headers["x-pisound-role"], "admin");

  const viaRelay = { [UI_FORWARD_HEADER]: UI_FORWARD_TOKEN, [UI_ROLE_HEADER]: "relay", [UI_ADMIN_HEADER]: "1" };
  const refused = await call(app, "POST", "/api/v1/dsp/sweep", { ip: "127.0.0.1", headers: viaRelay, payload: { all: true } });
  assert.equal(refused.statusCode, 403, "a relay forward is never LAN, even with the secret");
  assert.equal(calls.length, 1);
  await app.close();
});

test("gateway: proxied shapes, query strings and body checks", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  await call(app, "GET", "/api/v1/dsp/catalog?q=mic%204&visible=1&object=260", { ip: REMOTE });
  await call(app, "GET", "/api/v1/dsp/drift?objectAddress=260", { ip: REMOTE });
  await call(app, "GET", "/api/v1/dsp/catalog/mic-mixer.ch4.gain", { ip: REMOTE });
  await call(app, "POST", "/api/v1/dsp/sweep", { ip: LAN, payload: { object: 260 } });
  await call(app, "POST", "/api/v1/dsp/points/mic-mixer.ch4.gain", { ip: LAN, payload: { value: 40 } });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      "GET /api/v1/dsp/catalog?q=mic+4&visible=1&object=260",
      "GET /api/v1/dsp/drift?objectAddress=260",
      "GET /api/v1/dsp/catalog/mic-mixer.ch4.gain",
      "POST /api/v1/dsp/sweep",
      "POST /api/v1/dsp/points/mic-mixer.ch4.gain"
    ]
  );
  assert.deepEqual(calls[3]?.body, { object: 260 });
  assert.deepEqual(calls[4]?.body, { value: 40 });

  const bad = await call(app, "PUT", "/api/v1/dsp/watch", { ip: LAN, payload: ["not", "an", "object"] });
  assert.equal(bad.statusCode, 400);
  assert.equal(calls.length, 5, "a bad body is not sent on");
  await app.close();
});

// DSP meter leases: read-only subscriptions, open to LAN, relay and viewer. Only DELETE releases (no POST release).
const LEASE_CREATE = "/api/v1/dsp/meters/lease";
const LEASE_RELEASE = "/api/v1/dsp/meters/lease/lease-1";

test("UI allowlist: lease routes are not setup-class; POST and DELETE are viewer-ok, GET is a plain read", () => {
  assert.equal(findUiRoute("GET", LEASE_CREATE)?.module, "pisound");
  assert.equal(findUiRoute("GET", LEASE_CREATE)?.setup, undefined);
  for (const [method, url] of [["POST", LEASE_CREATE], ["DELETE", LEASE_RELEASE]] as const) {
    const rule = findUiRoute(method, url);
    assert.equal(rule?.module, "pisound", `${method} ${url}`);
    assert.equal(rule?.setup, undefined, `${method} ${url} is not setup-class`);
    assert.equal(rule?.viewerOk, true, `${method} ${url} is open to viewers`);
  }
  assert.equal(findUiRoute("PUT", "/api/v1/dsp/watch")?.viewerOk, undefined, "other writes stay closed to viewers");
});

test("UI: lease create, status and release reach the forward on the relay and for a viewer", async () => {
  const calls: string[] = [];
  const forward = async (_rule: UiRouteRule, req: { method: string; url: string }) => {
    calls.push(`${req.method} ${req.url}`);
    return { statusCode: 200, contentType: "application/json", body: "{}" };
  };
  const viewerAuth: UiAuthAdapter = { ...createOpenAuth(), authenticate: () => ({ role: "viewer" }) as never };
  for (const [role, auth] of [["relay", createOpenAuth()], ["lan", viewerAuth]] as const) {
    const app = buildUiListener({ role: role === "relay" ? "relay" : "lan", auth, forward, logger });
    assert.equal((await app.inject({ method: "GET", url: LEASE_CREATE })).statusCode, 200, `${role} GET`);
    assert.equal((await app.inject({ method: "POST", url: LEASE_CREATE, payload: { ttlMs: 30000 } })).statusCode, 200, `${role} POST`);
    assert.equal((await app.inject({ method: "DELETE", url: LEASE_RELEASE })).statusCode, 200, `${role} DELETE`);
    // A viewer's other writes are still refused before the forward.
    if (role === "lan") {
      const refused = await app.inject({ method: "PUT", url: "/api/v1/dsp/watch", payload: { entries: [] } });
      assert.equal(refused.statusCode, 403);
    }
    await app.close();
  }
  assert.deepEqual(calls, [
    "GET /api/v1/dsp/meters/lease",
    "POST /api/v1/dsp/meters/lease",
    "DELETE /api/v1/dsp/meters/lease/lease-1",
    "GET /api/v1/dsp/meters/lease",
    "POST /api/v1/dsp/meters/lease",
    "DELETE /api/v1/dsp/meters/lease/lease-1"
  ]);
});

test("gateway: lease create, renew, status and release are proxied from anywhere with no role header", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  assert.equal((await call(app, "GET", LEASE_CREATE, { ip: REMOTE })).statusCode, 200);
  assert.equal((await call(app, "POST", LEASE_CREATE, { ip: REMOTE, payload: { ttlMs: 30000 } })).statusCode, 200);
  assert.equal((await call(app, "POST", LEASE_CREATE, { ip: REMOTE, payload: { leaseId: "lease-1" } })).statusCode, 200);
  assert.equal((await call(app, "POST", LEASE_CREATE, { ip: REMOTE })).statusCode, 200, "create with no body");
  assert.equal((await call(app, "DELETE", "/api/v1/dsp/meters/lease/a%20b", { ip: REMOTE })).statusCode, 200);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      "GET /api/v1/dsp/meters/lease",
      "POST /api/v1/dsp/meters/lease",
      "POST /api/v1/dsp/meters/lease",
      "POST /api/v1/dsp/meters/lease",
      "DELETE /api/v1/dsp/meters/lease/a%20b"
    ]
  );
  assert.deepEqual(calls[1]?.body, { ttlMs: 30000 });
  assert.deepEqual(calls[2]?.body, { leaseId: "lease-1" });
  assert.equal(calls[3]?.body, undefined, "no body is sent when none is given");
  for (const c of calls) assert.equal(c.headers["x-pisound-role"], undefined, `${c.method} ${c.path} must not carry a role`);
  await app.close();
});

test("gateway: a non-object lease body is refused before it reaches pisound", async () => {
  const { calls, fetchFn } = fakePisound();
  const app = gateway(fetchFn);
  const res = await call(app, "POST", LEASE_CREATE, { ip: REMOTE, payload: ["not", "an", "object"] });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, "invalid_request");
  assert.equal(calls.length, 0);
  await app.close();
});
