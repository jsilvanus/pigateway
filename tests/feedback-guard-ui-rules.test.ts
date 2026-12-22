import { test } from "node:test";
import assert from "node:assert/strict";
import { findUiRoute } from "../src/ui/ui-listener.js";

test("picontrol UI can reach the feedback guard routes", () => {
  const read = findUiRoute("GET", "/api/v1/feedback-guard");
  assert.ok(read && read.module === "pisound" && !read.setup);
  const write = findUiRoute("PUT", "/api/v1/feedback-guard");
  assert.ok(write && write.module === "pisound" && write.setup === true);
  assert.ok(findUiRoute("POST", "/api/v1/feedback-guard/clear-banner"));
  assert.ok(findUiRoute("GET", "/api/v1/voice/feedback-guard"));
  const detectorPut = findUiRoute("PUT", "/api/v1/voice/feedback-guard");
  assert.ok(detectorPut && detectorPut.module === "pivoice" && !detectorPut.setup);
});
