import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { RulesEngine, type RuleAuditEntry, type RulesBroker, type RulesLogger } from "../src/rules/engine.js";
import { EventRingBuffer, redactEventData } from "../src/rules/event-buffer.js";
import { parseDryRunInput } from "../src/rules/dry-run.js";
import { RulesService } from "../src/rules/service.js";
import { RuleStore } from "../src/rules/store.js";
import { AuditLog } from "../src/rules/audit.js";
import { registerRulesRoutes, createRulesCaller } from "../src/rules/rules-routes.js";
import { validateRule } from "../src/rules/schema.js";
import type { Rule } from "../src/rules/types.js";
import type { GatewayEvent } from "../src/events.js";

const S = 1_000;
const T0 = Date.UTC(2026, 11, 20, 5, 0); // a Sunday, 07:00 in Helsinki
const iso = (ms: number) => new Date(ms).toISOString();
const quiet: RulesLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const LAN_IP = "192.168.1.20";
const REMOTE_IP = "203.0.113.7";

function must(doc: unknown): Rule {
  const checked = validateRule(doc);
  if (!checked.ok) throw new Error(checked.errors.join("; "));
  return checked.rule;
}

/** Stream-down rule: youtube offline while the rundown is not idle, notify Juha. `forTime` null means no `for`. */
function streamDown(extra: Record<string, unknown> = {}, forTime: string | null = "20s"): Rule {
  return must(streamDownDoc(extra, forTime));
}

function streamDownDoc(extra: Record<string, unknown> = {}, forTime: string | null = "20s"): Record<string, unknown> {
  return {
    id: "stream-down",
    name: "Stream is down",
    enabled: true,
    mode: "live",
    trigger: { events: ["youtube"] },
    when: {
      all: [
        { field: "youtube.state", op: "eq", value: "offline" },
        { not: { field: "world.rundown.phase", op: "eq", value: "idle" } },
      ],
      ...(forTime !== null ? { for: forTime } : {}),
    },
    cooldown: "10m",
    then: [{ type: "notify", contact: "juha", subject: "Stream is down", body: "YouTube went offline {{time}}" }],
    ...extra,
  };
}

// ---------------------------------------------------------------- fakes

class FakeBroker implements RulesBroker {
  private readonly listeners: Array<(event: GatewayEvent) => void> = [];
  readonly emitted: GatewayEvent[] = [];
  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.push(listener);
    return () => undefined;
  }
  emit(event: GatewayEvent): void {
    this.emitted.push(event);
    for (const listener of this.listeners) listener(event);
  }
  send(type: string, data: unknown): void {
    this.emit({ type, data } as unknown as GatewayEvent);
  }
}

/** Timers are recorded but never fire: tests move time by changing `current` and calling the engine directly. */
class FakeClock {
  current: number;
  constructor(start: number) {
    this.current = start;
  }
  now(): number {
    return this.current;
  }
  setTimeout(): unknown {
    return {};
  }
  clearTimeout(): void {
    /* no-op */
  }
}

interface Harness {
  engine: RulesEngine;
  broker: FakeBroker;
  clock: FakeClock;
  notifications: Array<[string, string, string]>;
  audits: RuleAuditEntry[];
}

function makeEngine(options: { eventBufferSize?: number } = {}): Harness {
  const broker = new FakeBroker();
  const clock = new FakeClock(T0);
  const notifications: Array<[string, string, string]> = [];
  const audits: RuleAuditEntry[] = [];
  const engine = new RulesEngine({
    broker,
    clock,
    notify: {
      send: (contact, subject, body) => {
        notifications.push([contact, subject, body]);
      },
    },
    ctxWorld: () => ({ rundown: { phase: "live" } }),
    logger: quiet,
    onAudit: (entry) => audits.push(entry),
    ...options,
  });
  return { engine, broker, clock, notifications, audits };
}

// ---------------------------------------------------------------- buffer

test("ring buffer keeps only the newest events and copies on read", () => {
  const ring = new EventRingBuffer(3);
  for (let i = 1; i <= 5; i++) ring.push("youtube", { state: `s${i}` }, i);
  const kept = ring.snapshot();
  assert.deepEqual(kept.map((e) => e.at), [3, 4, 5]);
  kept[0]!.at = 999;
  assert.equal(ring.snapshot()[0]!.at, 3, "a snapshot cannot change the buffer");
  assert.throws(() => new EventRingBuffer(0));
});

test("transcript and translation text never enter the buffer; metadata is kept", () => {
  const h = makeEngine();
  h.broker.send("transcript", {
    epoch: "e1",
    seq: 7,
    session: "sess",
    language: "fi",
    text: "SECRET WORDS",
    startedAt: 1,
    endedAt: 2,
    source: "auditor",
    auditorSeq: null,
  });
  h.broker.send("translation", { epoch: "e1", seq: 8, sourceSeq: 7, sourceKey: "k", session: "sess", source: "fi", lang: "en", text: "SECRET TRANSLATED" });
  h.broker.send("youtube", { state: "live" });

  const buffered = JSON.stringify(h.engine.recentEvents());
  assert.ok(!buffered.includes("SECRET"), "no transcript or translation text in the buffer");
  assert.ok(buffered.includes('"seq":7'), "transcript metadata is kept");
  assert.deepEqual(redactEventData("transcript", "not an object"), undefined);
  assert.deepEqual(redactEventData("youtube", { state: "live" }), { state: "live" }, "other types pass through");
});

test("the buffer records every bus event even when no rule watches it", () => {
  const h = makeEngine({ eventBufferSize: 2 });
  h.broker.send("atem", { program: 1 });
  h.broker.send("camera", { id: "a" });
  h.broker.send("matrix", { route: 2 });
  assert.deepEqual(h.engine.recentEvents().map((e) => e.type), ["camera", "matrix"]);
});

// ---------------------------------------------------------------- single event

test("a single sample event shows every leaf value, the result and the notify it would send", () => {
  const h = makeEngine();
  const result = h.engine.dryRun(streamDown({}, null), { event: { type: "youtube", data: { state: "offline" } } });
  assert.equal(result.result, true);
  assert.equal(result.evaluated, 1);
  assert.equal(result.leaves.length, 2);
  assert.deepEqual(
    { field: result.leaves[0]!.field, actual: result.leaves[0]!.actual, result: result.leaves[0]!.result },
    { field: "youtube.state", actual: "offline", result: true },
  );
  assert.equal(result.leaves[1]!.actual, "live", "world leaf shows the snapshot it read");
  assert.equal(result.leaves[1]!.result, false, "the leaf is false, so not() makes the branch true");
  assert.equal(result.wouldFire, true);
  assert.equal(result.wouldRun.length, 1);
  assert.equal(result.wouldRun[0]!.type, "notify");
  assert.equal(result.wouldRun[0]!.branch, "then");
  assert.equal(result.wouldRun[0]!.summary, `notify juha: Stream is down | YouTube went offline ${iso(T0)}`);
  assert.equal(h.notifications.length, 0, "nothing was sent");
});

test("a sample event with a for time is pending, not fired, and reports when it would fire", () => {
  const h = makeEngine();
  const result = h.engine.dryRun(streamDown(), { event: { type: "youtube", data: { state: "offline" } } });
  assert.equal(result.wouldFire, false);
  assert.equal(result.nextCheckAt, iso(T0 + 20 * S));
  assert.equal(result.wouldRun.length, 0);
});

test("an event the rule does not watch is shown but not evaluated", () => {
  const h = makeEngine();
  const result = h.engine.dryRun(streamDown(), { event: { type: "atem", data: { program: 1 } } });
  assert.equal(result.evaluated, 0);
  assert.equal(result.suppressed, "not-triggered");
  assert.equal(result.wouldFire, false);
  assert.equal(result.timeline.length, 0);
});

test("last overrides and a world override feed the condition", () => {
  const h = makeEngine();
  const doc = must({
    id: "pisound-gate",
    trigger: { events: ["youtube"] },
    when: { all: [{ field: "last.pisound.x", op: "gt", value: 3 }, { field: "world.rundown.phase", op: "eq", value: "live" }] },
    then: [{ type: "emit" }],
  });
  const withOverride = h.engine.dryRun(doc, {
    event: { type: "youtube", data: { state: "offline" } },
    last: { pisound: { data: { x: 5 } } },
    world: { rundown: { phase: "live" } },
  });
  assert.equal(withOverride.result, true);
  assert.equal(withOverride.leaves[0]!.actual, 5);

  const noPisound = h.engine.dryRun(doc, { event: { type: "youtube", data: {} } });
  assert.equal(noPisound.result, "unknown", "a missing source is unknown, never true");
  assert.equal(noPisound.wouldFire, false);
});

test("a dry run of a saved rule by id uses the rule's runtime enabled flag", () => {
  const h = makeEngine();
  h.engine.setRules([streamDown({ enabled: false })]);
  const result = h.engine.dryRun("stream-down", { event: { type: "youtube", data: { state: "offline" } } });
  assert.equal(result.suppressed, "disabled");
  assert.equal(result.wouldFire, false);
  assert.throws(() => h.engine.dryRun("nope", { event: { type: "youtube" } }), /unknown rule/);
});

test("actions the dry run cannot run are listed as would-run with their templates rendered", () => {
  const h = makeEngine();
  const doc = must({
    id: "registry",
    mode: "live",
    trigger: { events: ["youtube"] },
    when: { field: "youtube.state", op: "eq", value: "offline" },
    then: [
      { type: "action", id: "atem.cut", params: { input: 2 } },
      { type: "http", target: "pinotify", method: "POST", path: "/send" },
      { type: "rule", ruleId: "other", enabled: false, for: "30m" },
    ],
    else: [{ type: "emit", data: { note: "recovered" } }],
  });
  const result = h.engine.dryRun(doc, { event: { type: "youtube", data: { state: "offline" } } });
  assert.deepEqual(result.wouldRun.map((w) => [w.type, w.summary]), [
    ["action", 'run action atem.cut {"input":2}'],
    ["http", "POST pinotify /send"],
    ["rule", "disable rule other for 30m"],
  ]);
  assert.equal(result.wouldFire, true);
  assert.equal(h.engine.recentEvents().length, 0, "the dry run added no bus events to the buffer");
  assert.equal(h.audits.length, 0);
});

// ---------------------------------------------------------------- replay

test("replay of a youtube offline sequence: no fire before the for time, fire at it", () => {
  const h = makeEngine();
  h.engine.setRules([streamDown()]);
  h.clock.current = T0;
  h.broker.send("youtube", { state: "offline" });

  h.clock.current = T0 + 10 * S;
  const early = h.engine.dryRun("stream-down", { replay: true });
  assert.equal(early.input, "replay");
  assert.equal(early.wouldFire, false, "not before the 20 s for time");
  assert.equal(early.timeline.length, 1);
  assert.equal(early.timeline[0]!.fire, false);
  assert.equal(early.nextCheckAt, iso(T0 + 20 * S));

  h.clock.current = T0 + 25 * S;
  const later = h.engine.dryRun("stream-down", { replay: true });
  assert.equal(later.wouldFire, true, "fires once the for time has passed");
  assert.deepEqual(
    later.timeline.map((t) => [t.eventType, t.at, t.fire]),
    [
      ["youtube", iso(T0), false],
      ["timer", iso(T0 + 20 * S), true],
    ],
  );
  assert.equal(later.wouldRun.length, 1);
  assert.equal(later.wouldRun[0]!.at, iso(T0 + 20 * S), "the notify is timed at the firing, not at the replay");
  assert.equal(h.notifications.length, 0, "the replay sent nothing");
});

test("replay resets the for timer when the condition goes false in between", () => {
  const h = makeEngine();
  h.engine.setRules([streamDown()]);
  h.clock.current = T0;
  h.broker.send("youtube", { state: "offline" });
  h.clock.current = T0 + 5 * S;
  h.broker.send("youtube", { state: "live" });
  h.clock.current = T0 + 8 * S;
  h.broker.send("youtube", { state: "offline" });

  h.clock.current = T0 + 30 * S;
  const result = h.engine.dryRun("stream-down", { replay: true });
  const fire = result.timeline.find((t) => t.fire);
  assert.equal(fire?.at, iso(T0 + 28 * S), "the second offline episode is what counts: 20 s after T0+8");
});

test("replay with sinceMs looks only at recent events; an empty window gives unknown", () => {
  const h = makeEngine();
  h.engine.setRules([streamDown()]);
  h.clock.current = T0;
  h.broker.send("youtube", { state: "offline" });
  h.clock.current = T0 + 30 * S;
  const none = h.engine.dryRun("stream-down", { replay: true, sinceMs: 10 * S });
  assert.equal(none.evaluated, 0);
  assert.equal(none.result, "unknown");
  assert.equal(none.wouldFire, false);
  const all = h.engine.dryRun("stream-down", { replay: true, sinceMs: 60 * S });
  assert.equal(all.wouldFire, true);
});

test("a dry run of a rule with a cooldown reports the suppression as the live engine would", () => {
  const h = makeEngine();
  const doc = must({
    id: "instant",
    mode: "live",
    trigger: { events: ["youtube"] },
    when: { field: "youtube.state", op: "eq", value: "offline" },
    cooldown: "1m",
    rearm: "every-cooldown",
    then: [{ type: "emit" }],
  });
  h.engine.setRules([doc]);
  h.clock.current = T0;
  h.broker.send("youtube", { state: "offline" });
  h.clock.current = T0 + 5 * S;
  h.broker.send("youtube", { state: "live" });
  h.broker.send("youtube", { state: "offline" });
  const result = h.engine.dryRun("instant", { replay: true });
  assert.equal(result.timeline.filter((t) => t.fire).length, 1);
  assert.equal(result.timeline.find((t) => t.reason)?.reason, "cooldown");
});

// ---------------------------------------------------------------- no side effects

test("a dry run changes no rule state, sends nothing, publishes nothing and writes no audit", () => {
  const h = makeEngine();
  h.engine.setRules([streamDown({ mode: "live" }, null)]);
  h.clock.current = T0;
  const stateBefore = h.engine.getRuleState("stream-down");
  const emittedBefore = h.broker.emitted.length;
  const auditBefore = h.audits.length;
  const eventsBefore = h.engine.recentEvents().length;

  h.engine.dryRun("stream-down", { event: { type: "youtube", data: { state: "offline" } } });
  h.engine.dryRun("stream-down", { replay: true });
  h.engine.dryRun(streamDown(), { event: { type: "youtube", data: { state: "offline" } } });

  assert.deepEqual(h.engine.getRuleState("stream-down"), stateBefore, "live state unchanged");
  assert.equal(h.broker.emitted.length, emittedBefore, "no bus events published");
  assert.equal(h.audits.length, auditBefore, "no audit entries");
  assert.equal(h.notifications.length, 0, "notify was never called");
  assert.equal(h.engine.recentEvents().length, eventsBefore, "a dry run does not feed the buffer");

  // The live rule is untouched: its next real event still fires and notifies.
  h.broker.send("youtube", { state: "offline" });
  assert.equal(h.notifications.length, 1, "the live rule still fires on a real event");
  assert.equal(h.notifications[0]![0], "juha");
});

test("parseDryRunInput: accepts the two shapes and refuses the rest", () => {
  assert.equal(parseDryRunInput({ replay: true }).ok, true);
  assert.equal(parseDryRunInput({ event: { type: "youtube", data: {} }, now: "2026-12-20T05:00:00Z" }).ok, true);
  const refused: unknown[] = [
    null,
    {},
    { replay: false },
    { replay: true, last: {} },
    { replay: true, sinceMs: -1 },
    { replay: true, sinceMs: 1.5 },
    { event: { type: "nope" } },
    { event: { type: "youtube", extra: 1 } },
    { event: { type: "youtube" }, last: { nope: { data: {} } } },
    { event: { type: "youtube" }, last: { youtube: "x" } },
    { event: { type: "youtube" }, now: "not a time" },
    { event: { type: "youtube" }, surprise: true },
  ];
  for (const body of refused) assert.equal(parseDryRunInput(body).ok, false, JSON.stringify(body));
});

// ---------------------------------------------------------------- routes

const harnesses: Array<{ engine: RulesEngine; dir: string; app: FastifyInstance }> = [];
after(async () => {
  for (const h of harnesses) {
    h.engine.dispose();
    await h.app.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

function routeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "rules-dry-"));
  const store = new RuleStore(dir);
  const audit = new AuditLog(dir, { logger: quiet });
  let service: RulesService | undefined;
  const broker = new FakeBroker();
  const engine = new RulesEngine({
    broker,
    clock: new FakeClock(T0),
    notify: { send: () => undefined },
    ctxWorld: () => ({ rundown: { phase: "live" } }),
    logger: quiet,
    onAudit: (entry) => {
      audit.append(entry);
      service?.onEngineAudit(entry);
    },
  });
  service = new RulesService({ engine, store, logger: quiet });
  service.start();
  const app = Fastify();
  registerRulesRoutes(app, {
    service,
    store,
    engine,
    audit,
    caller: createRulesCaller({ authAllowedHosts: ["192.168.1.0/24"], groupRights: new Map() as never }),
  });
  harnesses.push({ engine, dir, app });
  return { app, store, audit, engine, service };
}

const post = (app: FastifyInstance, url: string, payload: unknown, ip = REMOTE_IP) =>
  app.inject({ method: "POST", url, remoteAddress: ip, payload: payload as object });

test("POST /rules/:id/test works from off the LAN and changes nothing", async () => {
  const h = routeHarness();
  h.service.upsert(streamDown({ mode: "live" }));
  const stateBefore = h.engine.getRuleState("stream-down");
  const storeBefore = h.store.list().length;

  const res = await post(h.app, "/api/v1/rules/stream-down/test", { event: { type: "youtube", data: { state: "offline" } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ruleId, "stream-down");
  assert.equal(res.json().wouldFire, false, "the for time is 20 s, so it is pending");
  assert.equal(res.json().nextCheckAt !== null, true);

  const replay = await post(h.app, "/api/v1/rules/stream-down/test", { replay: true });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().input, "replay");

  assert.deepEqual(h.engine.getRuleState("stream-down"), stateBefore);
  assert.equal(h.store.list().length, storeBefore);
  assert.equal(h.audit.read(10).length, 0, "a dry run writes no audit entry");
});

test("POST /rules/:id/test: unknown id is 404, bad input is 400", async () => {
  const h = routeHarness();
  h.service.upsert(streamDown());
  assert.equal((await post(h.app, "/api/v1/rules/nope/test", { replay: true })).json().error.code, "RULE_NOT_FOUND");
  assert.equal((await post(h.app, "/api/v1/rules/stream-down/test", { replay: false })).statusCode, 400);
  assert.equal((await post(h.app, "/api/v1/rules/stream-down/test", { event: { type: "nope" } })).statusCode, 400);
  assert.equal((await post(h.app, "/api/v1/rules/stream-down/test", { replay: true, sinceMs: -5 })).statusCode, 400);
  assert.equal((await post(h.app, "/api/v1/rules/stream-down/test", { event: { type: "youtube" }, bogus: 1 })).statusCode, 400);
  assert.equal((await post(h.app, "/api/v1/rules/bad%20id/test", { replay: true })).statusCode, 400);
});

test("POST /rules/test tries an unsaved rule: a valid one runs, an invalid one is 422, a sound action is refused", async () => {
  const h = routeHarness();
  const doc = streamDown({ mode: "live" });

  const ok = await post(h.app, "/api/v1/rules/test", { rule: doc, event: { type: "youtube", data: { state: "offline" } } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().ruleId, "stream-down");
  assert.equal(ok.json().mode, "live");
  assert.equal(h.store.list().length, 0, "an inline test saves nothing");
  assert.equal(h.audit.read(10).length, 0);

  const invalid = await post(h.app, "/api/v1/rules/test", { rule: { id: "x" }, replay: true });
  assert.equal(invalid.statusCode, 422);
  assert.equal(invalid.json().error.code, "RULE_INVALID");

  const sound = await post(h.app, "/api/v1/rules/test", {
    rule: streamDownDoc({ then: [{ type: "action", id: "pisound:master.volume", params: { volumePercent: 40 } }] }),
    replay: true,
  });
  assert.equal(sound.statusCode, 422);
  assert.match(sound.json().error.message, /sound\/DSP/);

  assert.equal((await post(h.app, "/api/v1/rules/test", { replay: true })).statusCode, 400, "rule is required");
  assert.equal((await post(h.app, "/api/v1/rules/test", { rule: doc, replay: true, extra: 1 })).statusCode, 400);
});

test("an inline replay over the gateway's buffer answers with a timeline and no side effects", async () => {
  const h = routeHarness();
  const doc = streamDown({ mode: "live" }, "5s");
  const res = await post(h.app, "/api/v1/rules/test", { rule: doc, replay: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().evaluated, 0, "the buffer is empty, so nothing is evaluated");
  assert.equal(res.json().result, "unknown");
  assert.equal(h.audit.read(10).length, 0);
});
