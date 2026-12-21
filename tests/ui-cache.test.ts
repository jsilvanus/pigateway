import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { buildUiListener, type UiAuthAdapter, type UiRole } from "../src/ui/ui-listener.js";

const SESSION = { role: "lan" as UiRole, user: { isAdmin: true }, rights: ["*:admin", "*:write", "*:read"] };

function stubAuth(): UiAuthAdapter {
  return {
    async login() {
      return null;
    },
    authenticate(request) {
      return request.headers["x-test-session"] === "admin" ? SESSION : null;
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

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function app() {
  return buildUiListener({
    role: "lan",
    auth: stubAuth(),
    forward: async (rule) => {
      if (rule.path.endsWith("image.png")) return { statusCode: 200, contentType: "image/png", body: PNG };
      if (rule.path === "/api/v1/designer/state") return { statusCode: 200, contentType: "application/json; charset=utf-8", body: '{"items":[1]}' };
      return { statusCode: 200, contentType: "application/json; charset=utf-8", body: '{"ok":true}' };
    },
    logger: Fastify({ logger: { level: "silent" } }).log
  });
}

test("UI listener: live JSON is never cached", async () => {
  const res = await app().inject({ method: "GET", url: "/api/v1/matrix", headers: { "x-test-session": "admin" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers.etag, undefined);
});

test("UI listener: the rundown designer state is revalidated by content hash", async () => {
  const a = app();
  const first = await a.inject({ method: "GET", url: "/api/v1/designer/state", headers: { "x-test-session": "admin" } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["cache-control"], "no-cache");
  const etag = String(first.headers.etag);
  assert.match(etag, /^"[0-9a-f]{32}"$/);

  const again = await a.inject({ method: "GET", url: "/api/v1/designer/state", headers: { "x-test-session": "admin", "if-none-match": etag } });
  assert.equal(again.statusCode, 304);
  assert.equal(again.body, "");
});

test("UI listener: library images get a content-hash ETag and answer 304 when unchanged", async () => {
  const a = app();
  const url = "/api/v1/pipgm/items/abc/steps/1/image.png";
  const first = await a.inject({ method: "GET", url, headers: { "x-test-session": "admin" } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers["content-type"], "image/png");
  assert.equal(first.headers["cache-control"], "no-cache");
  const etag = String(first.headers.etag);
  const again = await a.inject({ method: "GET", url, headers: { "x-test-session": "admin", "if-none-match": etag } });
  assert.equal(again.statusCode, 304);
});
