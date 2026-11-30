import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AuditorSseSource } from "../src/transcripts/auditor-sse-source.js";
import { TranscriptHub } from "../src/transcripts/transcript-hub.js";

type Line = { level: "info" | "warn"; obj: Record<string, unknown>; msg: string };

function recordingLogger() {
  const lines: Line[] = [];
  const logger = {
    info: (obj: Record<string, unknown>, msg: string) => lines.push({ level: "info", obj, msg }),
    warn: (obj: Record<string, unknown>, msg: string) => lines.push({ level: "warn", obj, msg }),
    debug: () => undefined
  };
  return { lines, logger: logger as unknown as NonNullable<ConstructorParameters<typeof AuditorSseSource>[0]["logger"]> };
}

async function until(predicate: () => boolean, ms = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("AuditorSseSource lifecycle logs", () => {
  it("says why nothing is followed when no Auditor URL is set", () => {
    const { lines, logger } = recordingLogger();
    const source = new AuditorSseSource({ hub: new TranscriptHub(), logger });
    source.start("sess-1");
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.level, "warn");
    assert.equal(lines[0]?.obj.event, "auditor_sse_not_configured");
    assert.equal(source.status().session, null);
  });

  it("logs start, a failed connect with its attempt number, and the reconnect schedule", async () => {
    const { lines, logger } = recordingLogger();
    const fetchFn = (async () => {
      throw new Error("connect ECONNREFUSED http://10.0.0.5:8090/v1/live/x/events");
    }) as unknown as typeof fetch;
    const source = new AuditorSseSource({ baseUrl: "http://auditor.test", hub: new TranscriptHub(), logger, fetchFn, minBackoffMs: 5, maxBackoffMs: 5 });
    source.start("sess-2");
    await until(() => lines.some((l) => l.obj.event === "auditor_sse_reconnect"));
    source.stop();
    const events = lines.map((l) => l.obj.event);
    assert.ok(events.includes("auditor_sse_start"));
    const error = lines.find((l) => l.obj.event === "auditor_sse_error");
    assert.equal(error?.level, "warn");
    assert.equal(error?.obj.attempt, 1);
    assert.equal(error?.obj.session, "sess-2");
    assert.ok(events.indexOf("auditor_sse_start") < events.indexOf("auditor_sse_error"));
    assert.ok(events.includes("auditor_sse_stop"));
  });

  it("logs when the Auditor says the session is gone and does not follow it further", async () => {
    const { lines, logger } = recordingLogger();
    const fetchFn = (async () => new Response("gone", { status: 410 })) as unknown as typeof fetch;
    const source = new AuditorSseSource({ baseUrl: "http://auditor.test", hub: new TranscriptHub(), logger, fetchFn });
    source.start("sess-3");
    await until(() => lines.some((l) => l.obj.event === "auditor_sse_session_gone"));
    const gone = lines.find((l) => l.obj.event === "auditor_sse_session_gone");
    assert.equal(gone?.obj.status, 410);
    assert.ok(!lines.some((l) => l.obj.event === "auditor_sse_reconnect"));
  });
});
