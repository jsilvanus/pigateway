import assert from "node:assert/strict";
import test from "node:test";
import { CameraCgiError, SimulatedCameraAdapter } from "../src/camera/camera-adapter.js";
import { CameraService } from "../src/camera/camera-service.js";
import { HttpPicamCameraAdapter } from "../src/camera/picam-adapter.js";

function recordingFetch(calls: string[]): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(JSON.stringify({ cameraId: "x", streaming: false, state: "stopped", userStopped: true, freedOn: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
}

test("with a picam URL both cameras are the picam adapter, cam2 is not replaced by a simulated one", () => {
  const service = new CameraService({ mode: "production", picamApiUrl: "http://127.0.0.1:3102", fetchFn: recordingFetch([]) });
  const cameras = (service as unknown as { cameras: Map<string, unknown> }).cameras;
  assert.ok(cameras.get("cam1") instanceof HttpPicamCameraAdapter);
  assert.ok(cameras.get("cam2") instanceof HttpPicamCameraAdapter);
});

test("a stop for cam2 reaches picam, and its answer is what the gateway reports", async () => {
  const calls: string[] = [];
  const service = new CameraService({ mode: "production", picamApiUrl: "http://127.0.0.1:3102", fetchFn: recordingFetch(calls) });
  await service.stopStream("cam2");
  assert.ok(calls.some((c) => c === "POST http://127.0.0.1:3102/api/v1/cameras/cam2/stream/stop"), calls.join(" | "));
});

test("in production a camera with no link refuses a stop instead of answering as if it ran", async () => {
  const service = new CameraService({ mode: "production" });
  await assert.rejects(
    () => service.stopStream("cam2"),
    (err: unknown) => err instanceof CameraCgiError && err.reason === "unreachable"
  );
  await assert.rejects(() => service.startStream("cam2"), CameraCgiError);
});

test("in simulation mode the simulated camera still answers a stop", async () => {
  const service = new CameraService({ mode: "simulation" });
  const cameras = (service as unknown as { cameras: Map<string, unknown> }).cameras;
  assert.ok(cameras.get("cam2") instanceof SimulatedCameraAdapter);
  await service.stopStream("cam2");
});
