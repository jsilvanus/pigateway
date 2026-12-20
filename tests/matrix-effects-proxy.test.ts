import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerMatrixProxyRoutes } from "../src/matrix/matrix-proxy-routes.js";

// The UI relay lists GET /api/v1/effects and GET /api/v1/outputs/rtsp; these routes must exist on the gateway,
// or the forward answers Fastify's default 404 "Route GET:... not found".
test("gateway proxies GET effects (query kept) and GET outputs/rtsp to pimatrix", async () => {
  const calls: string[] = [];
  const client = {
    async getEffects(query: string) {
      calls.push(`effects${query}`);
      return { items: [] };
    },
    async getRtspOutput() {
      calls.push("rtsp");
      return { sourceId: "rtmp1", streaming: false };
    }
  };
  const app = Fastify({ logger: false });
  registerMatrixProxyRoutes(app, { client: client as never });

  const effects = await app.inject({ method: "GET", url: "/api/v1/effects?includeHidden=true" });
  assert.equal(effects.statusCode, 200);
  assert.deepEqual(effects.json(), { items: [] });

  const rtsp = await app.inject({ method: "GET", url: "/api/v1/outputs/rtsp" });
  assert.equal(rtsp.statusCode, 200);
  assert.equal(rtsp.json().sourceId, "rtmp1");

  assert.deepEqual(calls, ["effects?includeHidden=true", "rtsp"]);
  await app.close();
});
