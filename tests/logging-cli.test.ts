import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// @ts-expect-error plain ESM without types
import { run, shortcut } from "../cli/cli.mjs";

const spec = JSON.parse(readFileSync(new URL("../openapi/openapi.json", import.meta.url), "utf8"));

test("logging short forms map to the generated commands", () => {
  assert.deepEqual(shortcut(["logging"]), ["logging-get"]);
  assert.deepEqual(shortcut(["logging", "on", "--ttl", "30"]), ["logging-set", "--timing", "true", "--ttlMinutes", "30"]);
  assert.deepEqual(shortcut(["logging", "off"]), ["logging-set", "--timing", "false"]);
  assert.deepEqual(shortcut(["logging", "timing", "--since", "5"]), ["logging-timing", "--since", "5"]);
  assert.deepEqual(shortcut(["logging", "chain", "on"]), ["logging-chain-set", "--timing", "true"]);
  assert.deepEqual(shortcut(["logging", "chain", "off"]), ["logging-chain-set", "--timing", "false"]);
  assert.deepEqual(shortcut(["logging", "chain"]), ["logging-chain-get"]);
  assert.equal(shortcut(["health"]), null);
});

test("logging chain off sends a PUT with timing false to the gateway", async () => {
  const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
    return new Response(JSON.stringify({ pigateway: { timing: false } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  let printed = "";
  const code = await run(["logging", "chain", "off"], { PIGATEWAY_URL: "http://gw.test" }, spec, {
    fetchImpl,
    out: (s: string) => (printed += s),
    err: () => {},
  });
  assert.equal(code, 0);
  assert.equal(calls[0]!.method, "PUT");
  assert.equal(calls[0]!.url, "http://gw.test/api/v1/logging/chain");
  assert.equal(calls[0]!.body, '{"timing":false}');
});
