import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ECHO_WINDOW_MS, RulesEngine, type RuleAuditEntry, type RulesBroker, type RulesClock } from "../src/rules/engine.js";
import { createHttpExecutor, RuleRefusedError, type RuleExecutors } from "../src/rules/executors.js";
import { parseHttpTargets } from "../src/rules/http-targets.js";
import { validateRule } from "../src/rules/schema.js";
import { isJsonValue } from "../src/rules/safety.js";
import type { Rule, RuleAction } from "../src/rules/types.js";
import type { GatewayEvent } from "../src/events.js";

// ---------------------------------------------------------------- fakes

const TOKEN = "SECRET-TOKEN-123";
const T0 = Date.UTC(2026, 11, 20, 5, 0);

class FakeBroker implements RulesBroker {
  private readonly listeners: Array<(event: GatewayEvent) => void> = [];
  readonly emitted: GatewayEvent[] = [];
  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.push(listener);
    return () => undefined;
  }
  emit(event: GatewayEvent): void {
    this.emitted.push(event);
    for (const listener of [...this.listeners]) listener(event);
  }
  send(type: string, data: unknown): void {
    this.emit({ type, data } as unknown as GatewayEvent);
  }
}

/** A clock whose time the test moves by hand. Rule timers are not used by these tests. */
class ManualClock implements RulesClock {
  current = T0;
  now(): number {
    return this.current;
  }
  setTimeout(): number {
    return 0;
  }
  clearTimeout(): void {
    return undefined;
  }
}

interface LogLine {
  level: string;
  obj: Record<string, unknown>;
  msg: string;
}

function makeLogger() {
  const lines: LogLine[] = [];
  const log = (level: string) => (obj: Record<string, unknown>, msg: string) => {
    lines.push({ level, obj, msg });
  };
  return { lines, info: log("info"), warn: log("warn"), error: log("error") };
}

/** Registry and HTTP fakes. Records every call so tests can assert "never executed". */
function fakeExecutors(options: { registered?: string[]; runResult?: { ok: boolean; error?: string } } = {}) {
  const registered = new Set(options.registered ?? ["atem.cut", "graphics.clear"]);
  const runCalls: Array<{ id: string; params: Record<string, unknown>; actor: string }> = [];
  const httpCalls: Array<{ target: string; method: string; path: string; body: unknown }> = [];
  const executors: RuleExecutors = {
    hasAction: (id) => registered.has(id),
    runAction: async (id, params, actor) => {
      runCalls.push({ id, params, actor });
      return options.runResult ?? { ok: true, target: "fake" };
    },
    httpCall: async (target, method, path, body) => {
      httpCalls.push({ target, method, path, body });
      return { status: 204 };
    },
  };
  return { executors, runCalls, httpCalls };
}

function harness(options: { actionsEnabled?: boolean; executors?: RuleExecutors | undefined; withExecutors?: boolean } = {}) {
  const broker = new FakeBroker();
  const clock = new ManualClock();
  const logger = makeLogger();
  const audit: RuleAuditEntry[] = [];
  const fakes = fakeExecutors();
  const engine = new RulesEngine({
    broker,
    clock,
    notify: { send: async () => ({ ok: true }) },
    ctxWorld: () => ({}),
    logger,
    onAudit: (entry) => audit.push(entry),
    actionsEnabled: options.actionsEnabled ?? true,
    executors: options.withExecutors === false ? undefined : (options.executors ?? fakes.executors),
  });
  return { broker, clock, logger, audit, engine, ...fakes };
}

/** A rule document through validateRule, so tests use the production defaults and checks. */
function ruleDoc(id: string, then: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    mode: "live",
    armed: true,
    trigger: { events: ["youtube"] },
    when: { field: "youtube.state", op: "eq", value: "offline" },
    then,
    ...extra,
  };
}

function must(doc: Record<string, unknown>): Rule {
  const result = validateRule(doc);
  if (!result.ok) throw new Error(`fixture rule invalid: ${result.errors.join("; ")}`);
  return result.rule;
}

const offline = (): [string, unknown] => ["youtube", { state: "offline" }];

function auditOf(h: { audit: RuleAuditEntry[] }, type: string, kind = "action"): RuleAuditEntry[] {
  return h.audit.filter((e) => e.kind === kind && e.detail["type"] === type);
}

const HTTP_RAW = JSON.stringify({
  pi: {
    baseUrl: "http://127.0.0.1:3101",
    token: TOKEN,
    allow: [
      { method: "POST", pathPrefix: "/api/v1/lights/" },
      { method: "GET", pathPrefix: "/api/v1/status" },
    ],
  },
});

// ---------------------------------------------------------------- run-time gate

test('master switch off (default): an action step is not executed and is audited as would-have-run, master-off', async () => {
  const h = harness({ actionsEnabled: false });
  h.engine.setRules([must(ruleDoc("off", [{ type: "action", id: "atem.cut", params: {} }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  const [entry] = auditOf(h, "action");
  assert.equal(entry?.detail["status"], "would-have-run");
  assert.equal(entry?.detail["gate"], "master-off");
});

test("master switch off also covers http: nothing is sent, audited as would-have-run", async () => {
  const h = harness({ actionsEnabled: false });
  h.engine.setRules([must(ruleDoc("off-http", [{ type: "http", target: "pi", method: "GET", path: "/api/v1/status" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.httpCalls.length, 0);
  assert.equal(auditOf(h, "http")[0]?.detail["gate"], "master-off");
});

test("master switch on but the engine has no executors: the switch reads off and nothing runs", () => {
  const h = harness({ actionsEnabled: true, withExecutors: false });
  assert.equal(h.engine.actionsEnabled(), false);
});

test("mode dry with the master switch on: no execution, gate not-live", async () => {
  const h = harness();
  h.engine.setRules([must(ruleDoc("dry-mode", [{ type: "action", id: "atem.cut" }], { mode: "dry" }))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  assert.equal(auditOf(h, "action")[0]?.detail["gate"], "not-live");
});

test("live but not armed, master on: no execution, gate not-armed", async () => {
  const h = harness();
  h.engine.setRules([must(ruleDoc("unarmed", [{ type: "action", id: "atem.cut" }], { armed: false }))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  assert.equal(auditOf(h, "action")[0]?.detail["gate"], "not-armed");
});

test("all three gates open: the registry is called once with actor rule:<id>, and the result is audited ok", async () => {
  const h = harness();
  h.engine.setRules([must(ruleDoc("cut-on-stream", [{ type: "action", id: "atem.cut", params: { input: 2 } }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.deepEqual(h.runCalls, [{ id: "atem.cut", params: { input: 2 }, actor: "rule:cut-on-stream" }]);
  assert.equal(auditOf(h, "action")[0]?.detail["status"], "ok");
});

test("all gates open: an http step calls the executor once and audits only the status", async () => {
  const h = harness();
  h.engine.setRules([must(ruleDoc("http-ok", [{ type: "http", target: "pi", method: "POST", path: "/api/v1/lights/3", body: { on: true } }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.httpCalls.length, 1);
  assert.equal(h.httpCalls[0]?.path, "/api/v1/lights/3");
  const [entry] = auditOf(h, "http");
  assert.equal(entry?.detail["status"], "ok");
  assert.equal(entry?.detail["httpStatus"], 204);
});

test("an action id that is not registered is audited as an error and never executed", async () => {
  const h = harness();
  h.engine.setRules([must(ruleDoc("unknown-id", [{ type: "action", id: "atem.explode" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  assert.equal(auditOf(h, "action")[0]?.detail["status"], "error");
});

test("a failed registry result is audited as failed; the bus is not disturbed", async () => {
  const fakes = fakeExecutors({ runResult: { ok: false, error: "Video switch is not connected" } });
  const h = harness({ executors: fakes.executors });
  h.engine.setRules([must(ruleDoc("registry-fail", [{ type: "action", id: "atem.cut" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  const [entry] = auditOf(h, "action");
  assert.equal(entry?.detail["status"], "failed");
  assert.equal(entry?.detail["error"], "Video switch is not connected");
});

test("a non-JSON payload (a function inside params) is blocked at run time", async () => {
  const h = harness();
  const rule = must(ruleDoc("fn-params", [{ type: "action", id: "atem.cut", params: {} }]));
  (rule.then[0] as { params: Record<string, unknown> }).params = { bad: () => 1 };
  h.engine.setRules([rule]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.audit.find((e) => e.kind === "blocked")?.detail["reason"], "non-json-payload");
  assert.equal(isJsonValue({ a: [1, "x", null, true] }), true);
  assert.equal(isJsonValue({ a: () => 1 }), false);
});

// ---------------------------------------------------------------- sound ban at run time

test("a sound action id hand-written into a rule (past validation) is refused at run time, audited as blocked", async () => {
  const h = harness();
  const rule = must(ruleDoc("hand-edited", [{ type: "emit" }]));
  rule.then = [{ type: "action", id: "pisound.mute" } as RuleAction];
  h.engine.setRules([rule]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.runCalls.length, 0);
  const blocked = h.audit.find((e) => e.kind === "blocked");
  assert.equal(blocked?.detail["reason"], "sound-or-dsp");
});

test("a sound http path hand-written into a rule is refused at run time, even with every gate open", async () => {
  const h = harness();
  const rule = must(ruleDoc("hand-edited-http", [{ type: "emit" }]));
  rule.then = [{ type: "http", target: "pi", method: "POST", path: "/dsp/mute" } as RuleAction];
  h.engine.setRules([rule]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.httpCalls.length, 0);
  assert.equal(h.audit.filter((e) => e.kind === "blocked").length, 1);
});

test("the sound ban holds in dry-run too: a sound action is blocked, not shown as would-have-run", async () => {
  const h = harness({ actionsEnabled: false });
  const rule = must(ruleDoc("dry-sound", [{ type: "emit" }], { mode: "dry" }));
  rule.then = [{ type: "action", id: "agc.set" } as RuleAction];
  h.engine.setRules([rule]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(h.audit.filter((e) => e.kind === "blocked").length, 1);
  assert.equal(auditOf(h, "action").length, 0);
});

// ---------------------------------------------------------------- http allow-list

test("http: an unknown target, a disallowed method, a disallowed path and an unsafe path are each refused before any fetch", async () => {
  const fetchCalls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const call = createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn });

  await assert.rejects(call("missing", "GET", "/api/v1/status"), RuleRefusedError);
  await assert.rejects(call("pi", "DELETE", "/api/v1/lights/3"), RuleRefusedError);
  await assert.rejects(call("pi", "POST", "/api/v1/other"), RuleRefusedError);
  await assert.rejects(call("pi", "POST", "/api/v1/lights/../../dsp"), RuleRefusedError);
  await assert.rejects(call("pi", "GET", "/api/v1/status", { x: 1 }), RuleRefusedError);
  assert.equal(fetchCalls.length, 0);

  await call("pi", "POST", "/api/v1/lights/3", { on: true });
  assert.equal(fetchCalls.length, 1);
});

test("http: a refused step is audited as refused, with no fetch", async () => {
  const fetchCalls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    fetchCalls.push(String(url));
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const h = harness({ executors: { ...fakeExecutors().executors, httpCall: createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn }) } });
  h.engine.setRules([must(ruleDoc("bad-method", [{ type: "http", target: "pi", method: "DELETE", path: "/api/v1/lights/3" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  assert.equal(fetchCalls.length, 0);
  assert.equal(auditOf(h, "http")[0]?.detail["status"], "refused");
});

test("http: the request goes only to the target origin, without redirects, and carries the bearer token", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const call = createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn });
  await call("pi", "GET", "/api/v1/status");
  assert.equal(seen[0]?.url, "http://127.0.0.1:3101/api/v1/status");
  assert.equal(seen[0]?.init.redirect, "manual");
  assert.equal((seen[0]?.init.headers as Record<string, string>)["authorization"], `Bearer ${TOKEN}`);
});

test("http: a timeout (5 s by default, shortened here) is caught and audited as failed", async () => {
  // A never-answering server. The keep-alive timer holds the event loop open, because AbortSignal.timeout is unref'd.
  const fetchFn = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => undefined, 1_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason);
      });
    })) as unknown as typeof fetch;
  const timed = createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn, timeoutMs: 20 });
  const h = harness({ executors: { ...fakeExecutors().executors, httpCall: timed } });
  h.engine.setRules([must(ruleDoc("slow", [{ type: "http", target: "pi", method: "GET", path: "/api/v1/status" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  const [entry] = auditOf(h, "http");
  assert.equal(entry?.detail["status"], "failed");
  assert.equal(entry?.detail["error"], "timed out after 0.02 s");
});

test("http: a non-2xx answer and a network failure are each audited as failed, and nothing throws into the bus", async () => {
  const run = async (fetchFn: typeof fetch) => {
    const httpCall = createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn });
    const h = harness({ executors: { ...fakeExecutors().executors, httpCall } });
    h.engine.setRules([must(ruleDoc("flaky", [{ type: "http", target: "pi", method: "GET", path: "/api/v1/status" }]))]);
    assert.doesNotThrow(() => h.broker.send(...offline()));
    await h.engine.idle();
    return auditOf(h, "http")[0]?.detail ?? {};
  };
  const answer500 = await run((async () => new Response(null, { status: 500 })) as unknown as typeof fetch);
  assert.equal(answer500["status"], "failed");
  assert.equal(answer500["httpStatus"], 500);
  const network = await run((async () => {
    throw new TypeError("fetch failed to 127.0.0.1");
  }) as unknown as typeof fetch);
  assert.equal(network["status"], "failed");
  assert.equal(network["error"], "request failed (TypeError)");
});

// ---------------------------------------------------------------- tokens never audited or logged

test("tokens are absent from the audit, the logger and the bus, on success and on failure", async () => {
  const fetchFn = (async () => {
    throw new TypeError(`boom Bearer ${TOKEN}`);
  }) as unknown as typeof fetch;
  const httpCall = createHttpExecutor({ targets: parseHttpTargets(HTTP_RAW).targets, fetchFn });
  const h = harness({ executors: { ...fakeExecutors().executors, httpCall } });
  h.engine.setRules([must(ruleDoc("secret", [{ type: "http", target: "pi", method: "GET", path: "/api/v1/status" }]))]);
  h.broker.send(...offline());
  await h.engine.idle();
  const everything = JSON.stringify({ audit: h.audit, log: h.logger.lines, bus: h.broker.emitted });
  assert.equal(everything.includes(TOKEN), false);
  assert.equal(everything.includes("127.0.0.1"), false, "target host is not written to the audit either");
});

test("a target token that is not valid JSON in the env never reaches the config problems", () => {
  const broken = `{"pi": {"baseUrl": "http://127.0.0.1:3101", "token": "${TOKEN}", "allow": [}`;
  const parsed = parseHttpTargets(broken);
  assert.equal(parsed.targets.size, 0);
  assert.equal(JSON.stringify(parsed.problems).includes(TOKEN), false);
});

// ---------------------------------------------------------------- config

test("config: non-private hosts are rejected (targets dropped, problem reported); loopback and RFC 1918 are accepted", () => {
  const raw = JSON.stringify({
    internet: { baseUrl: "https://example.com", allow: [{ method: "GET", pathPrefix: "/" }] },
    public: { baseUrl: "http://8.8.8.8:80", allow: [{ method: "GET", pathPrefix: "/" }] },
    edge172: { baseUrl: "http://172.32.0.1", allow: [{ method: "GET", pathPrefix: "/" }] },
    creds: { baseUrl: "http://user:pw@127.0.0.1", allow: [{ method: "GET", pathPrefix: "/" }] },
    loopback: { baseUrl: "http://127.0.0.1:3101", allow: [{ method: "GET", pathPrefix: "/" }] },
    lan10: { baseUrl: "http://10.1.2.3", allow: [{ method: "GET", pathPrefix: "/" }] },
    lan172: { baseUrl: "http://172.16.5.5:8080", allow: [{ method: "GET", pathPrefix: "/" }] },
    lan192: { baseUrl: "http://192.168.1.20", allow: [{ method: "GET", pathPrefix: "/" }] },
    local: { baseUrl: "http://localhost:3101", allow: [{ method: "GET", pathPrefix: "/" }] },
  });
  const parsed = parseHttpTargets(raw);
  assert.deepEqual([...parsed.targets.keys()].sort(), ["lan10", "lan172", "lan192", "local", "loopback"]);
  assert.equal(parsed.problems.length, 4);
});

test("config: invalid JSON loads no targets and logs one problem; the gateway still starts", () => {
  const config = loadConfig({ PIGATEWAY_RULES_HTTP_TARGETS: "{not json" });
  assert.equal(config.rulesHttpTargets.size, 0);
  assert.equal(config.rulesHttpTargetProblems.length, 1);
});

test("config: PIGATEWAY_RULES_ACT defaults to off, accepts on, and rejects anything else", () => {
  assert.equal(loadConfig({}).rulesActEnabled, false);
  assert.equal(loadConfig({ PIGATEWAY_RULES_ACT: "on" }).rulesActEnabled, true);
  assert.equal(loadConfig({ PIGATEWAY_RULES_ACT: "off" }).rulesActEnabled, false);
  assert.throws(() => loadConfig({ PIGATEWAY_RULES_ACT: "yes" }), /PIGATEWAY_RULES_ACT must be off or on/);
});

test("validation: a sound http path is refused at save time, and a traversal path is refused too", () => {
  const bad = validateRule(ruleDoc("save-time", [{ type: "http", target: "pi", method: "POST", path: "/dsp/mute" }]));
  assert.equal(bad.ok, false);
  const traversal = validateRule(ruleDoc("traversal", [{ type: "http", target: "pi", method: "GET", path: "/api/../dsp" }]));
  assert.equal(traversal.ok, false);
});

// ---------------------------------------------------------------- loops

test("echo: an atem action whose resulting atem and action events match the same rule does not refire it", async () => {
  const broker = new FakeBroker();
  const clock = new ManualClock();
  const runCalls: string[] = [];
  const executors: RuleExecutors = {
    hasAction: () => true,
    runAction: async (id, _params, actor) => {
      runCalls.push(`${id} as ${actor}`);
      // What the registry and the switch do: an `action` event tagged with the actor, then the hardware's atem event.
      broker.send("action", { actor, action: id, ok: true });
      broker.send("atem", { programInput: 1 });
      return { ok: true };
    },
    httpCall: async () => ({ status: 204 }),
  };
  const audit: RuleAuditEntry[] = [];
  const engine = new RulesEngine({
    broker,
    clock,
    notify: { send: async () => ({}) },
    ctxWorld: () => ({}),
    logger: makeLogger(),
    onAudit: (e) => audit.push(e),
    actionsEnabled: true,
    executors,
  });
  engine.setRules([
    must({
      id: "cut-loop",
      name: "cut-loop",
      mode: "live",
      armed: true,
      trigger: { events: ["atem", "action"] },
      when: { field: "atem.programInput", op: "eq", value: 1 },
      then: [{ type: "action", id: "atem.cut" }],
    }),
  ]);

  broker.send("atem", { programInput: 1 });
  await engine.idle();
  assert.deepEqual(runCalls, ["atem.cut as rule:cut-loop"], "the action ran once; its echoes did not refire it");
  assert.equal(audit.filter((e) => e.kind === "fired").length, 1);

  // After the echo window, a genuine change to the condition fires the rule again.
  clock.current += ECHO_WINDOW_MS + 1_000;
  broker.send("atem", { programInput: 2 });
  broker.send("atem", { programInput: 1 });
  await engine.idle();
  assert.equal(runCalls.length, 2);
});

// ---------------------------------------------------------------- dry-run gate

test("dry run shows the gate on action and http steps and executes nothing", async () => {
  const h = harness({ actionsEnabled: false });
  const liveRule = must(ruleDoc("preview", [
    { type: "notify", contact: "juha", subject: "s", body: "b" },
    { type: "action", id: "atem.cut" },
    { type: "http", target: "pi", method: "GET", path: "/api/v1/status" },
  ]));
  h.engine.setRules([liveRule]);
  const off = h.engine.dryRun("preview", { event: { type: "youtube", data: { state: "offline" } } });
  assert.deepEqual(off.wouldRun.map((w) => [w.type, w.gate]), [
    ["notify", undefined],
    ["action", "master-off"],
    ["http", "master-off"],
  ]);
  assert.equal(h.runCalls.length + h.httpCalls.length, 0);

  const armed = h.engine.dryRun(must(ruleDoc("preview-on", [{ type: "action", id: "atem.cut" }])), {
    event: { type: "youtube", data: { state: "offline" } },
  });
  assert.equal(armed.wouldRun[0]?.gate, "master-off", "the switch is off on this engine, whatever the rule says");

  const on = harness({ actionsEnabled: true });
  on.engine.setRules([liveRule]);
  const open = on.engine.dryRun("preview", { event: { type: "youtube", data: { state: "offline" } } });
  assert.deepEqual(open.wouldRun.map((w) => w.gate), [undefined, "open", "open"]);
  assert.equal(on.runCalls.length + on.httpCalls.length, 0);
});

// ---------------------------------------------------------------- routes

test("GET /api/v1/rules exposes actionsEnabled: off by default, on with PIGATEWAY_RULES_ACT=on", async () => {
  const rulesDir = mkdtempSync(join(tmpdir(), "rules-actions-"));
  try {
    const off = buildApp(loadConfig({ PIGATEWAY_RULES_DIR: rulesDir }));
    await off.ready();
    assert.equal((await off.inject({ method: "GET", url: "/api/v1/rules" })).json().actionsEnabled, false);
    await off.close();

    const on = buildApp(loadConfig({ PIGATEWAY_RULES_DIR: rulesDir, PIGATEWAY_RULES_ACT: "on" }));
    await on.ready();
    assert.equal((await on.inject({ method: "GET", url: "/api/v1/rules" })).json().actionsEnabled, true);
    await on.close();
  } finally {
    rmSync(rulesDir, { recursive: true, force: true });
  }
});
