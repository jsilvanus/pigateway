import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { LogTail } from "../src/log/log-tail.js";

const line = (obj: Record<string, unknown>) => JSON.stringify({ time: 1700000000000, pid: 1, hostname: "h", ...obj });

describe("LogTail ring", () => {
  it("keeps pino JSON lines with level, component and event lifted out", () => {
    const tail = new LogTail({ write: () => undefined });
    tail.add(line({ level: 40, component: "transcripts", event: "auditor_sse_error", attempt: 2, msg: "stream interrupted" }));
    const { records, last } = tail.records();
    assert.equal(last, 1);
    assert.equal(records[0]?.level, "warn");
    assert.equal(records[0]?.component, "transcripts");
    assert.equal(records[0]?.event, "auditor_sse_error");
    assert.equal(records[0]?.msg, "stream interrupted");
    assert.deepEqual(records[0]?.data, { attempt: 2 });
  });

  it("filters by since, level and component and keeps the newest when limited", () => {
    const tail = new LogTail({ write: () => undefined });
    tail.add(line({ level: 30, component: "pivoice", msg: "a" }));
    tail.add(line({ level: 50, component: "pivoice", msg: "b" }));
    tail.add(line({ level: 30, component: "http", msg: "c" }));
    tail.add(line({ level: 30, component: "pivoice", msg: "d" }));
    assert.deepEqual(tail.records({ since: 1 }).records.map((r) => r.msg), ["b", "c", "d"]);
    assert.deepEqual(tail.records({ level: "warn" }).records.map((r) => r.msg), ["b"]);
    assert.deepEqual(tail.records({ component: "pivoice" }).records.map((r) => r.msg), ["a", "b", "d"]);
    assert.deepEqual(tail.records({ limit: 2 }).records.map((r) => r.msg), ["c", "d"]);
  });

  it("drops the oldest lines beyond its size and reports the oldest one kept", () => {
    const tail = new LogTail({ size: 3, write: () => undefined });
    for (let i = 1; i <= 5; i++) tail.add(line({ level: 30, msg: `m${i}` }));
    const out = tail.records();
    assert.deepEqual(out.records.map((r) => r.msg), ["m3", "m4", "m5"]);
    assert.equal(out.oldest, 3);
    assert.equal(out.last, 5);
  });

  it("keeps a line that is not JSON as text and cuts a huge line", () => {
    const tail = new LogTail({ write: () => undefined });
    tail.add("plain text line");
    tail.add(line({ level: 30, msg: "x".repeat(10_000) }));
    const [plain, huge] = tail.records().records;
    assert.equal(plain?.msg, "plain text line");
    assert.equal(huge?.truncated, true);
  });

  it("writes every line through unchanged", () => {
    const written: string[] = [];
    const tail = new LogTail({ write: (l) => written.push(l) });
    tail.stream().write(line({ level: 30, msg: "ok" }) + "\n");
    assert.equal(written.length, 1);
  });
});

describe("GET /api/v1/logs", () => {
  it("returns lines the app logged, filtered by component, and validates its query", async () => {
    const app = buildApp(loadConfig({}));
    await app.ready();
    try {
      app.log.warn({ event: "test_tail_line", component: "tailtest" }, "tail test message");
      const res = await app.inject({ method: "GET", url: "/api/v1/logs?component=tailtest" });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { records: Array<{ event: string; msg: string; level: string }>; last: number };
      assert.equal(body.records.at(-1)?.event, "test_tail_line");
      assert.equal(body.records.at(-1)?.level, "warn");
      assert.ok(body.last >= 1);
      const bad = await app.inject({ method: "GET", url: "/api/v1/logs?since=-1" });
      assert.equal(bad.statusCode, 400);
      const badLevel = await app.inject({ method: "GET", url: "/api/v1/logs?level=loud" });
      assert.equal(badLevel.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});
