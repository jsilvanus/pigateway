import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { buildUiListener, type UiAuthAdapter, type UiRole } from "../src/ui/ui-listener.js";

// A Tunnus admin on the relay has role "lan" (PR 84), so the role alone cannot say the page is outside the LAN.
// The session answer names the listener that served it.
const ADMIN = { role: "lan" as UiRole, user: { isAdmin: true, name: "Test Admin" }, rights: ["*:admin", "*:write", "*:read"] };

function stubAuth(): UiAuthAdapter {
  return {
    async login() {
      return null;
    },
    authenticate(request) {
      return request.headers["x-test-session"] === "admin" ? ADMIN : null;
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

function listener(role: "lan" | "relay") {
  return buildUiListener({
    role,
    auth: stubAuth(),
    forward: async () => ({ statusCode: 200, contentType: "application/json", body: "{}" }),
    logger: Fastify({ logger: { level: "silent" } }).log
  });
}

test("session answer names the listener: relay for a relay admin, lan for a LAN admin", async () => {
  const relay = await listener("relay").inject({ method: "GET", url: "/ui/api/session", headers: { "x-test-session": "admin" } });
  assert.equal(relay.statusCode, 200);
  assert.equal(relay.json().listener, "relay");
  assert.equal(relay.json().role, "lan");

  const lan = await listener("lan").inject({ method: "GET", url: "/ui/api/session", headers: { "x-test-session": "admin" } });
  assert.equal(lan.json().listener, "lan");
});
