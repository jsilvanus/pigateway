import test from "node:test";
import assert from "node:assert/strict";
import { readOnAirDetail } from "../src/atem/atem-onair-detail.js";

function me(over: Record<string, unknown> = {}) {
  return {
    programInput: 3,
    previewInput: 1,
    transitionPosition: { inTransition: false, remainingFrames: 0 },
    upstreamKeyers: [],
    ...over,
  };
}
const stateOf = (mixEffects: unknown[]) => ({ video: { mixEffects } });

test("detail: plain program, no keyers, one mix effect is idle and off air", () => {
  const d = readOnAirDetail(stateOf([me(), undefined]), 0);
  assert.deepEqual(d, {
    programSource: "plain",
    pictureInPicture: false,
    upstreamKeyers: [],
    otherMixEffects: "idle",
  });
});

test("detail: SuperSource and media player programs are reported as such", () => {
  assert.equal(readOnAirDetail(stateOf([me({ programInput: 6000 })]), 0)?.programSource, "superSource");
  assert.equal(readOnAirDetail(stateOf([me({ programInput: 3010 })]), 0)?.programSource, "media");
  assert.equal(readOnAirDetail(stateOf([me({ programInput: 2001 })]), 0)?.programSource, "plain", "colour generator");
  assert.equal(readOnAirDetail(stateOf([me({ programInput: 9999 })]), 0)?.programSource, "unknown");
});

test("detail: a DVE keyer on air is picture-in-picture; a DVE off air is not", () => {
  const dveOn = { onAir: true, fillSource: 1, mixEffectKeyType: 3 };
  assert.equal(readOnAirDetail(stateOf([me({ upstreamKeyers: [dveOn] })]), 0)?.pictureInPicture, true);
  const dveOff = { onAir: false, fillSource: 1, mixEffectKeyType: 3 };
  assert.equal(readOnAirDetail(stateOf([me({ upstreamKeyers: [dveOff] })]), 0)?.pictureInPicture, false);
});

test("detail: a DVE is recognised by its settings even without a key type", () => {
  const dve = { onAir: true, fillSource: 1, dveSettings: { sizeX: 1 } };
  const d = readOnAirDetail(stateOf([me({ upstreamKeyers: [dve] })]), 0);
  assert.equal(d?.upstreamKeyers !== "unknown" && d?.upstreamKeyers[0]?.kind, "dve");
  assert.equal(d?.pictureInPicture, true);
});

test("detail: an upstream keyer's fill is published only when it is a plain source", () => {
  const plainFill = { onAir: true, fillSource: 2, mixEffectKeyType: 0 };
  const superFill = { onAir: true, fillSource: 6000, mixEffectKeyType: 0 };
  const mediaFill = { onAir: true, fillSource: 3010, mixEffectKeyType: 0 };
  const d1 = readOnAirDetail(stateOf([me({ upstreamKeyers: [plainFill] })]), 0);
  assert.equal(d1?.upstreamKeyers !== "unknown" && d1?.upstreamKeyers[0]?.fillSource, 2);
  const d2 = readOnAirDetail(stateOf([me({ upstreamKeyers: [superFill] })]), 0);
  assert.equal(d2?.upstreamKeyers !== "unknown" && d2?.upstreamKeyers[0]?.fillSource, null);
  const d3 = readOnAirDetail(stateOf([me({ upstreamKeyers: [mediaFill] })]), 0);
  assert.equal(d3?.upstreamKeyers !== "unknown" && d3?.upstreamKeyers[0]?.fillSource, null);
});

test("detail: a keyer with no on-air flag makes the keyers unknown", () => {
  const d = readOnAirDetail(stateOf([me({ upstreamKeyers: [{ fillSource: 1 }] })]), 0);
  assert.equal(d?.upstreamKeyers, "unknown");
  assert.equal(d?.pictureInPicture, "unknown");
});

test("detail: missing keyer list is unknown", () => {
  const d = readOnAirDetail(stateOf([me({ upstreamKeyers: undefined })]), 0);
  assert.equal(d?.upstreamKeyers, "unknown");
  assert.equal(d?.pictureInPicture, "unknown");
});

test("detail: another mix effect with a non-black program or a transition is active; missing data is unknown", () => {
  const active = readOnAirDetail(stateOf([me(), me({ programInput: 2 })]), 0);
  assert.equal(active?.otherMixEffects, "active");
  const moving = readOnAirDetail(stateOf([me(), me({ programInput: 0, transitionPosition: { inTransition: true } })]), 0);
  assert.equal(moving?.otherMixEffects, "active");
  const black = readOnAirDetail(stateOf([me(), me({ programInput: 0 })]), 0);
  assert.equal(black?.otherMixEffects, "idle");
  const unread = readOnAirDetail(stateOf([me(), { programInput: 2 }]), 0);
  assert.equal(unread?.otherMixEffects, "unknown");
});

test("detail: unreadable state gives no detail at all", () => {
  assert.equal(readOnAirDetail(undefined, 0), undefined);
  assert.equal(readOnAirDetail({}, 0), undefined);
  assert.equal(readOnAirDetail(stateOf([undefined]), 0), undefined);
  assert.equal(readOnAirDetail(stateOf([me({ programInput: "x" })]), 0), undefined);
});
