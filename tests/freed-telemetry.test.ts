import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import {
  decodeFreedPacket,
  encodeFreedPacket,
  verifyFreedChecksum,
  FreedUdpReceiver,
  shouldEmitFreed
} from "../src/camera/freed-receiver.js";
import { GatewayEventBroker } from "../src/events.js";

test("FreeD encoding and decoding works with checksum verification", () => {
  const packet = encodeFreedPacket({
    camId: 1,
    panDeg: 45.5,
    tiltDeg: -12.25,
    rollDeg: 0,
    xMm: 1200,
    yMm: -350,
    zMm: 1800,
    zoom: 50000,
    focus: 12000
  });

  assert.equal(packet.length, 29);
  assert.equal(verifyFreedChecksum(packet), true);

  const decoded = decodeFreedPacket(packet);
  assert.ok(decoded);
  assert.equal(decoded.camId, 1);
  assert.equal(decoded.pan, 45.5);
  assert.equal(decoded.tilt, -12.25);
  assert.equal(decoded.x, 1200);
  assert.equal(decoded.y, -350);
  assert.equal(decoded.z, 1800);
  assert.equal(decoded.zoom, 50000);
  assert.equal(decoded.focus, 12000);
});

test("FreedUdpReceiver receives datagrams and emits SSE events", async (t) => {
  const eventBroker = new GatewayEventBroker();
  const receiver = new FreedUdpReceiver({
    host: "127.0.0.1",
    port: 0, // ephemeral port
    eventBroker
  });

  await receiver.start();
  t.after(async () => {
    await receiver.stop();
  });

  const boundPort = receiver.getBoundPort();
  assert.ok(boundPort > 0);

  const events: any[] = [];
  const unsubscribe = eventBroker.subscribe((event) => {
    if (event.type === "freed") {
      events.push(event.data);
    }
  });
  t.after(() => unsubscribe());

  // Send a test packet
  const packet = encodeFreedPacket({
    camId: 2,
    panDeg: 90.0,
    tiltDeg: 5.0,
    zoom: 12345
  });

  const client = dgram.createSocket("udp4");
  t.after(() => client.close());

  await new Promise<void>((resolve, reject) => {
    client.send(packet, boundPort, "127.0.0.1", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // Wait briefly for socket message event
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(events.length, 1);
  assert.equal(events[0]?.camId, 2);
  assert.equal(events[0]?.pan, 90.0);

  const cached = receiver.getTelemetry(2);
  assert.ok(cached);
  assert.equal(cached.pan, 90.0);
});

test("FreedUdpReceiver forwards datagrams to configured forward targets", async (t) => {
  // Setup a destination socket that receives forwarded datagrams
  const forwardTargetSocket = dgram.createSocket("udp4");
  t.after(() => forwardTargetSocket.close());
  await new Promise<void>((resolve) => forwardTargetSocket.bind(0, "127.0.0.1", () => resolve()));
  const forwardTargetPort = forwardTargetSocket.address().port;

  const forwardedPackets: Buffer[] = [];
  forwardTargetSocket.on("message", (buf) => {
    forwardedPackets.push(buf);
  });

  const receiver = new FreedUdpReceiver({
    host: "127.0.0.1",
    port: 0,
    forwardTargets: [{ host: "127.0.0.1", port: forwardTargetPort }]
  });

  await receiver.start();
  t.after(async () => {
    await receiver.stop();
  });

  const packet = encodeFreedPacket({
    camId: 1,
    panDeg: -15.5,
    tiltDeg: 3.2,
    zoom: 8000
  });

  const client = dgram.createSocket("udp4");
  t.after(() => client.close());

  await new Promise<void>((resolve, reject) => {
    client.send(packet, receiver.getBoundPort(), "127.0.0.1", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  await new Promise((r) => setTimeout(r, 50));

  assert.equal(forwardedPackets.length, 1);
  assert.equal(forwardedPackets[0]!.length, 29);
  const decoded = decodeFreedPacket(forwardedPackets[0]!);
  assert.ok(decoded);
  assert.equal(decoded.camId, 1);
  assert.equal(decoded.pan, -15.5);
});

const pose = { camId: 1, pan: 10, tilt: 2, roll: 0, x: 1, y: 2, z: 3, zoom: 100, focus: 5, receivedAt: "t" };
const poseKey = "10|2|0|1|2|3|100|5";

test("FreeD on a moving camera: every packet is emitted", () => {
  let st = shouldEmitFreed(undefined, pose, 0, 1000).state;
  for (let t = 15; t <= 240; t += 15) {
    const moved = t < 100 ? { ...pose, pan: 10 + t / 100 } : pose;
    const d = shouldEmitFreed(st, moved, t, 1000);
    assert.equal(d.emit, true, `packet at ${t} ms`);
    st = d.state;
  }
});

test("FreeD after a move stops: full rate for 250 ms, then only the heartbeat", () => {
  // The last change at t=100; packets at 64 Hz after it.
  let st = { key: poseKey, at: 100, changedAt: 100 };
  const emitted: number[] = [];
  for (let t = 115; t <= 1500; t += 15) {
    const d = shouldEmitFreed(st, pose, t, 1000);
    if (d.emit) emitted.push(t);
    st = d.state;
  }
  // Every packet within 250 ms of the change goes out (115 .. 340), so three stationary packets
  // are seen in about 45 ms, as before.
  for (let t = 115; t < 350; t += 15) assert.ok(emitted.includes(t), `stationary packet at ${t} ms`);
  // After that, one per heartbeat (1 s), not every packet.
  const late = emitted.filter((t) => t >= 350);
  assert.ok(late.length > 0 && late.length <= 2, `late packets: ${late}`);
});

test("FreeD: a still camera sends a heartbeat, not every packet", () => {
  // Well after the start-up burst: between 1 s and 2 s of a still camera, only heartbeats go out.
  let st = shouldEmitFreed(undefined, pose, 0, 1000).state;
  let count = 0;
  for (let t = 1; t <= 2000; t += 15) {
    const d = shouldEmitFreed(st, pose, t, 1000);
    if (d.emit && t >= 1000) count++;
    st = d.state;
  }
  assert.ok(count <= 2, `emitted ${count} packets in 1 s while still`);
});

test("FreeD: tiny changes count as changes", () => {
  const last = { key: poseKey, at: 0, changedAt: 0 };
  assert.equal(shouldEmitFreed(last, { ...pose, pan: 10.001 }, 5000, 1000).emit, true);
});
