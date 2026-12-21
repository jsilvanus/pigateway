import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { makeRemoteGate } from "../src/ui/ui-setup.js";

// A PIN session has no Tunnus user and no rights. With the temporary exception on, it may see the camera previews
// through the relay, and nothing else.
const PIN_SESSION = { role: "relay" as const };

test("PIN session: the preview is allowed only with PIGATEWAY_UI_REMOTE_PIN_PREVIEW on", () => {
  const log = Fastify({ logger: { level: "silent" } }).log;
  const on = makeRemoteGate({ uiRemoteAdmin: true, uiRemotePinPreview: true } as any, log);
  const off = makeRemoteGate({ uiRemoteAdmin: true, uiRemotePinPreview: false } as any, log);
  assert.equal(on("preview", PIN_SESSION), true);
  assert.equal(off("preview", PIN_SESSION), false);
  assert.equal(on("setup", PIN_SESSION), false);
  assert.equal(on("atem", PIN_SESSION), false);
});
