import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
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

// Mimics MediaMTX HLS: without the check cookie it redirects to the same URL with cookieCheck=1 and sets the cookie.
function fakeMediaMtx(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const hasCookie = (req.headers.cookie ?? "").includes("mtxcheck=1");
      if (!hasCookie && !url.searchParams.has("cookieCheck")) {
        res.writeHead(302, { location: `${url.pathname}?cookieCheck=1`, "set-cookie": "mtxcheck=1; Path=/; HttpOnly" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U");
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
  });
}

test("preview: MediaMTX cookie redirect is rewritten to the relay path and the cookie is kept", async () => {
  const mtx = await fakeMediaMtx();
  try {
    const log = Fastify({ logger: { level: "silent" } }).log;
    const app = buildUiListener({
      role: "lan",
      auth: stubAuth(),
      forward: async () => ({ statusCode: 200, contentType: "application/json", body: "{}" }),
      previewUpstream: mtx.url,
      logger: log
    });

    const first = await app.inject({ method: "GET", url: "/api/v1/preview/cam1/index.m3u8", headers: { "x-test-session": "admin" } });
    assert.equal(first.statusCode, 302);
    // Relative: the relay is served under /picontrol on the VPS, so an absolute path would miss it.
    assert.equal(first.headers.location, "index.m3u8?cookieCheck=1", "redirect is relative to the requested file");
    assert.match(String(first.headers["set-cookie"]), /mtxcheck=1/);

    const second = await app.inject({
      method: "GET",
      url: "/api/v1/preview/cam1/index.m3u8?cookieCheck=1",
      headers: { "x-test-session": "admin", cookie: "mtxcheck=1" }
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.body, "#EXTM3U");
  } finally {
    mtx.server.close();
  }
});
