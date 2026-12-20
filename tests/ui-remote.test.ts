import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { buildUiListener, type UiAuthAdapter, type UiRole } from "../src/ui/ui-listener.js";
import { makeRemoteGate } from "../src/ui/ui-setup.js";

// Sessions as the real adapter gives them through the relay: an admin is role "lan" (PR 84), an operator and a viewer keep their roles.
const SESSIONS: Record<string, { role: UiRole; user?: unknown; rights?: string[] }> = {
  admin: { role: "lan", user: { isAdmin: true, isOperator: true }, rights: ["*:admin", "*:write", "*:read"] },
  operator: { role: "relay", user: { isAdmin: false, isOperator: true }, rights: ["*:write", "*:read"] },
  viewer: { role: "viewer", user: { isAdmin: false, isOperator: false }, rights: ["*:read"] }
};

function stubAuth(): UiAuthAdapter {
  return {
    async login() {
      return null;
    },
    authenticate(request) {
      return SESSIONS[String(request.headers["x-test-session"] ?? "")] ?? null;
    },
    logout() {},
    cookie() {
      return "";
    },
    clearCookie() {
      return "";
    }
  };
}

function relayApp(opts: { env?: boolean; gateFile?: string; previewUpstream?: string }) {
  const log = Fastify({ logger: { level: "silent" } }).log;
  // Only the two gate fields are read by makeRemoteGate.
  const config = { uiRemoteAdmin: opts.env ?? true, uiRemoteGateFile: opts.gateFile } as Parameters<typeof makeRemoteGate>[0];
  return buildUiListener({
    role: "relay",
    auth: stubAuth(),
    forward: async () => ({ statusCode: 200, contentType: "application/json", body: "{}" }),
    remoteGate: makeRemoteGate(config, log),
    previewUpstream: opts.previewUpstream,
    logger: log
  });
}

// setup route (pivoice, setup) and ATEM route (piswitch, lanOnly)
const SETUP = { method: "PUT" as const, url: "/api/v1/activity/idle-close", payload: { enabled: true } };
const ATEM = { method: "GET" as const, url: "/api/v1/video-mixer" };

test("relay: admin reaches setup and ATEM through the relay when every gate is open", async () => {
  const app = relayApp({});
  const setup = await app.inject({ ...SETUP, headers: { "x-test-session": "admin" } });
  const atem = await app.inject({ ...ATEM, headers: { "x-test-session": "admin" } });
  assert.equal(setup.statusCode, 200);
  assert.equal(atem.statusCode, 200);
});

test("relay: the env gate (PIGATEWAY_UI_REMOTE_ADMIN off) closes setup and ATEM for admins", async () => {
  const app = relayApp({ env: false });
  const setup = await app.inject({ ...SETUP, headers: { "x-test-session": "admin" } });
  const atem = await app.inject({ ...ATEM, headers: { "x-test-session": "admin" } });
  assert.equal(setup.statusCode, 403);
  assert.equal(setup.json().error.code, "REMOTE_GATE_CLOSED");
  assert.equal(atem.statusCode, 403);
});

test("relay: the soft gate file closes one capability without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-remote-"));
  const gateFile = join(dir, "gates.json");
  writeFileSync(gateFile, JSON.stringify({ setup: false }));
  const app = relayApp({ gateFile });
  const setup = await app.inject({ ...SETUP, headers: { "x-test-session": "admin" } });
  const atem = await app.inject({ ...ATEM, headers: { "x-test-session": "admin" } });
  assert.equal(setup.statusCode, 403);
  assert.equal(atem.statusCode, 200, "ATEM stays open when only setup is closed");
});

test("relay: a broken soft gate file closes remote capabilities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-remote-"));
  const gateFile = join(dir, "gates.json");
  writeFileSync(gateFile, "{not json");
  const app = relayApp({ gateFile });
  const atem = await app.inject({ ...ATEM, headers: { "x-test-session": "admin" } });
  assert.equal(atem.statusCode, 403);
});

test("relay: an operator without the admin right cannot use setup or ATEM", async () => {
  const app = relayApp({});
  const setup = await app.inject({ ...SETUP, headers: { "x-test-session": "operator" } });
  const atem = await app.inject({ ...ATEM, headers: { "x-test-session": "operator" } });
  assert.equal(setup.statusCode, 403);
  assert.equal(atem.statusCode, 403);
});

async function fakeHls(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U ${req.url}`);
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
  });
}

test("relay: the camera preview is proxied for admin and operator, and refused for viewer and anonymous", async () => {
  const hls = await fakeHls();
  try {
    const app = relayApp({ previewUpstream: hls.url });
    const admin = await app.inject({ method: "GET", url: "/api/v1/preview/cam1/index.m3u8", headers: { "x-test-session": "admin" } });
    assert.equal(admin.statusCode, 200);
    assert.equal(admin.body, "#EXTM3U /cam1/index.m3u8");
    assert.equal(admin.headers["content-type"], "application/vnd.apple.mpegurl");
    assert.equal(admin.headers["cache-control"], "no-store");

    const operator = await app.inject({ method: "GET", url: "/api/v1/preview/cam2/index.m3u8", headers: { "x-test-session": "operator" } });
    assert.equal(operator.statusCode, 200);

    const viewer = await app.inject({ method: "GET", url: "/api/v1/preview/cam1/index.m3u8", headers: { "x-test-session": "viewer" } });
    assert.equal(viewer.statusCode, 403);

    const anon = await app.inject({ method: "GET", url: "/api/v1/preview/cam1/index.m3u8" });
    assert.equal(anon.statusCode, 401);
  } finally {
    hls.server.close();
  }
});

test("relay: the camera preview refuses characters outside the source-name set", async () => {
  const hls = await fakeHls();
  try {
    const app = relayApp({ previewUpstream: hls.url });
    // The URL parser already resolves dot segments, so the path check is what stops odd names reaching MediaMTX.
    const odd = await app.inject({ method: "GET", url: "/api/v1/preview/cam%201/index.m3u8", headers: { "x-test-session": "admin" } });
    assert.equal(odd.statusCode, 400);
  } finally {
    hls.server.close();
  }
});

test("relay: the camera preview answers 404 when no upstream is configured", async () => {
  const app = relayApp({});
  const res = await app.inject({ method: "GET", url: "/api/v1/preview/cam1/index.m3u8", headers: { "x-test-session": "admin" } });
  assert.equal(res.statusCode, 404);
});
