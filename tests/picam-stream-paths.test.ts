import assert from "node:assert/strict";
import test from "node:test";
import { HttpPicamCameraAdapter } from "../src/camera/picam-adapter.js";

// PiCam serves /api/v1/cameras/:id/stream/start and /stream/stop. The gateway must call those exact paths.
test("PiCam adapter starts and stops a stream on the /stream/start and /stream/stop routes", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: String(init?.method ?? "GET") });
    const body = url.endsWith("/stream/start") ? { streamUrl: "rtmp://pi/cam1" } : { streaming: false };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const cam = new HttpPicamCameraAdapter({ id: "cam1", label: "Camera 1", baseUrl: "http://127.0.0.1:3102", fetchFn });
  const url = await cam.startStream();
  assert.equal(url, "rtmp://pi/cam1");
  await cam.stopStream();

  // Only the POSTs matter here: the adapter also reads the camera snapshot with a GET when it is created.
  assert.deepEqual(calls.filter((c) => c.method === "POST"), [
    { url: "http://127.0.0.1:3102/api/v1/cameras/cam1/stream/start", method: "POST" },
    { url: "http://127.0.0.1:3102/api/v1/cameras/cam1/stream/stop", method: "POST" }
  ]);
});
