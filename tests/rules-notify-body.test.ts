import assert from "node:assert/strict";
import { test } from "node:test";
import { pinotifyBody } from "../src/rules/notify-body.js";

test("rule notify maps to the pinotify body shape", () => {
  assert.deepEqual(pinotifyBody("juha", "Stream down", "went offline"), {
    channel: "email",
    contact: "juha",
    subject: "Stream down",
    text: "went offline",
    trigger: "rule"
  });
});

test("subject and text are cut to pinotify's limits", () => {
  const b = pinotifyBody("juha", "s".repeat(500), "t".repeat(5000));
  assert.equal(b.subject.length, 200);
  assert.equal(b.text.length, 1000);
});
