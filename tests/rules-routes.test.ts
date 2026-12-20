import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { registerRulesRoutes, createRulesCaller } from "../src/rules/rules-routes.js";
import { RulesEngine, type RulesBroker } from "../src/rules/engine.js";
import { systemClock } from "../src/rules/engine.js";
import { RulesService } from "../src/rules/service.js";
import { RuleStore } from "../src/rules/store.js";
import { AuditLog } from "../src/rules/audit.js";
import { parseGroupRights, rightsForGroups, hasRight } from "../src/auth/rights.js";
import type { GatewayEvent } from "../src/events.js";
import { UI_ADMIN_HEADER, UI_FORWARD_HEADER, UI_FORWARD_TOKEN, UI_ROLE_HEADER } from "../src/pisound/dsp-caller.js";

const LAN_IP = "192.168.1.20";
const REMOTE_IP = "203.0.113.7";
const LAN_LIST = ["192.168.1.0/24"];
const API_KEY = "test-api-key";
// Group names are the parish's own; these stand in for them.
const GROUP_RIGHTS = parseGroupRights("writers=rules:write;operators=@operator;admins=@admin;viewers=@viewer");

const ADMIN = { sub: "admin-1", name: "Admin", groups: ["admins"], isAdmin: true };
const WRITER = { sub: "writer-1", name: "Writer", groups: ["writers"], isAdmin: false };
const OPERATOR = { sub: "op-1", name: "Operator", groups: ["operators"], isAdmin: false };
const VIEWER = { sub: "view-1", name: "Viewer", groups: ["viewers"], isAdmin: false };

const silent = Fastify({ logger: { level: "silent" } }).log;

class FakeBroker implements RulesBroker {
  private readonly listeners: Array<(event: GatewayEvent) => void> = [];
  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.push(listener);
    return () => undefined;
  }
  emit(event: GatewayEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface Harness {
  app: FastifyInstance;
  dir: string;
  store: RuleStore;
  audit: AuditLog;
  engine: RulesEngine;
  service: RulesService;
}

const harnesses: Harness[] = [];

/** The gateway with the rules routes and a real service, store, audit log and engine on a temp dir. */
function harness(options: { apiKey?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "rules-routes-"));
  const store = new RuleStore(dir);
  const audit = new AuditLog(dir, { logger: silent });
  let service: RulesService | undefined;
  const engine = new RulesEngine({
    broker: new FakeBroker(),
    clock: systemClock,
    notify: { send: () => undefined },
    ctxWorld: () => ({}),
    logger: silent,
    onAudit: (entry) => {
      audit.append(entry);
      service?.onEngineAudit(entry);
    },
  });
  service = new RulesService({ engine, store, logger: silent });
  service.start();

  const app = Fastify();
  // Stands in for the gateway's auth hook: a verified Tunnus user arrives as request.user (see oidc.ts).
  app.addHook("onRequest", async (request) => {
    const raw = request.headers["x-test-user"];
    if (typeof raw === "string") (request as unknown as { user: unknown }).user = JSON.parse(raw);
  });
  registerRulesRoutes(app, {
    service,
    store,
    engine,
    audit,
    caller: createRulesCaller({ authAllowedHosts: LAN_LIST, apiKey: options.apiKey, groupRights: GROUP_RIGHTS }),
  });
  const h: Harness = { app, dir, store, audit, engine, service };
  harnesses.push(h);
  return h;
}

after(async () => {
  for (const h of harnesses) {
    h.engine.dispose();
    await h.app.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

interface Who {
  ip?: string;
  user?: object;
  key?: string;
  actor?: string;
}

function call(app: FastifyInstance, method: string, url: string, who: Who = {}, payload?: unknown) {
  const headers: Record<string, string> = {};
  if (who.user) headers["x-test-user"] = JSON.stringify(who.user);
  if (who.key) headers["x-api-key"] = who.key;
  if (who.actor) headers["x-actor"] = who.actor;
  return app.inject({
    method: method as "GET",
    url,
    remoteAddress: who.ip ?? LAN_IP,
    headers,
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

const lan = (user?: object): Who => ({ ip: LAN_IP, ...(user ? { user } : {}) });
const remote = (user?: object): Who => ({ ip: REMOTE_IP, ...(user ? { user } : {}) });

function rule(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Rule ${id}`,
    trigger: { events: ["youtube"] },
    when: { field: "youtube.state", op: "eq", value: "offline" },
    then: [{ type: "notify", contact: "juha", subject: "Down", body: "down {{time}}" }],
    ...extra,
  };
}

// ---------------------------------------------------------------- off

test("without a rules service every rules route answers 503 RULES_NOT_CONFIGURED", async () => {
  const app = Fastify();
  registerRulesRoutes(app, undefined);
  const probes: Array<[string, string]> = [
    ["GET", "/api/v1/rules"],
    ["GET", "/api/v1/rules/log"],
    ["GET", "/api/v1/rules/stream-down"],
    ["GET", "/api/v1/rules/stream-down/state"],
    ["POST", "/api/v1/rules"],
    ["POST", "/api/v1/rules/validate"],
    ["PUT", "/api/v1/rules/stream-down"],
    ["DELETE", "/api/v1/rules/stream-down"],
    ["POST", "/api/v1/rules/stream-down/enable"],
    ["POST", "/api/v1/rules/stream-down/disable"],
    ["POST", "/api/v1/rules/enable"],
    ["POST", "/api/v1/rules/disable"],
    ["POST", "/api/v1/rules/test"],
    ["POST", "/api/v1/rules/stream-down/test"],
  ];
  for (const [method, url] of probes) {
    const res = await app.inject({ method: method as "GET", url, remoteAddress: LAN_IP, payload: method === "GET" ? undefined : {} });
    assert.equal(res.statusCode, 503, `${method} ${url}`);
    assert.equal(res.json().error.code, "RULES_NOT_CONFIGURED");
  }
  await app.close();
});

// ---------------------------------------------------------------- reads

test("reads are open to any caller: list with state, get, state, log and validate", async () => {
  const h = harness();
  assert.equal((await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"))).statusCode, 201);

  const list = await call(h.app, "GET", "/api/v1/rules", remote());
  assert.equal(list.statusCode, 200);
  const [item] = list.json().rules;
  assert.equal(item.id, "stream-down");
  assert.equal(item.mode, "dry");
  assert.ok(item.state, "list carries the runtime state");

  assert.equal((await call(h.app, "GET", "/api/v1/rules/stream-down", remote())).json().id, "stream-down");
  assert.equal((await call(h.app, "GET", "/api/v1/rules/stream-down/state", remote())).json().ruleId, "stream-down");
  assert.equal((await call(h.app, "GET", "/api/v1/rules/nope", remote())).json().error.code, "RULE_NOT_FOUND");
  assert.equal((await call(h.app, "GET", "/api/v1/rules/nope/state", remote())).statusCode, 404);
  assert.equal((await call(h.app, "GET", "/api/v1/rules/log", remote())).statusCode, 200);
  assert.equal((await call(h.app, "POST", "/api/v1/rules/validate", remote(), rule("other"))).statusCode, 200);
});

test("log query: limit, ruleId and kind are checked and filter the audit entries", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/a-rule", lan(WRITER), rule("a-rule"));
  await call(h.app, "PUT", "/api/v1/rules/b-rule", lan(WRITER), rule("b-rule"));

  const all = await call(h.app, "GET", "/api/v1/rules/log", remote());
  assert.equal(all.json().entries.length, 2);
  assert.equal((await call(h.app, "GET", "/api/v1/rules/log?limit=0", remote())).json().error.code, "invalid_request");
  assert.equal((await call(h.app, "GET", "/api/v1/rules/log?limit=501", remote())).statusCode, 400);
  assert.equal((await call(h.app, "GET", "/api/v1/rules/log?kind=bogus", remote())).statusCode, 400);

  const one = await call(h.app, "GET", "/api/v1/rules/log?limit=1", remote());
  assert.equal(one.json().entries.length, 1);
  const byRule = await call(h.app, "GET", "/api/v1/rules/log?ruleId=a-rule&kind=saved", remote());
  assert.deepEqual(byRule.json().entries.map((e: { ruleId: string }) => e.ruleId), ["a-rule"]);
});

// ---------------------------------------------------------------- validate

test("validate rejects a sound action with 422 and saves nothing", async () => {
  const h = harness();
  const soundRule = rule("volume", { then: [{ type: "action", id: "pisound:master.volume", params: { volumePercent: 40 } }] });
  const res = await call(h.app, "POST", "/api/v1/rules/validate", lan(ADMIN), soundRule);
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().error.code, "RULE_INVALID");
  assert.equal(h.store.list().length, 0);
  assert.equal(existsSync(join(h.dir, "volume.json")), false);

  const ok = await call(h.app, "POST", "/api/v1/rules/validate", remote(), rule("fine"));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().rule.mode, "dry", "validate fills in the defaults");
  assert.equal(h.store.list().length, 0, "validate never saves");
});

// ---------------------------------------------------------------- create, replace, delete

test("PUT stores the rule as dry by default and it is listed; a body id must match the path", async () => {
  const h = harness();
  const res = await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"));
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().mode, "dry");
  assert.equal(res.json().armed, false);
  assert.ok(existsSync(join(h.dir, "stream-down.json")), "the rule file is written");

  const again = await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down", { name: "Renamed" }));
  assert.equal(again.statusCode, 200, "PUT replaces an existing rule");
  assert.equal(h.store.get("stream-down")?.name, "Renamed");

  const mismatch = await call(h.app, "PUT", "/api/v1/rules/other", lan(WRITER), rule("stream-down"));
  assert.equal(mismatch.statusCode, 400);
  assert.equal(mismatch.json().error.code, "ID_MISMATCH");
});

test("PUT with a rule that fails the safety check is a 422 and nothing is stored", async () => {
  const h = harness();
  const res = await call(h.app, "PUT", "/api/v1/rules/volume", lan(WRITER), rule("volume", { then: [{ type: "action", id: "pisound:x" }] }));
  assert.equal(res.statusCode, 422);
  assert.equal(h.store.get("volume"), undefined);
});

test("POST creates a rule and refuses an id that exists", async () => {
  const h = harness();
  assert.equal((await call(h.app, "POST", "/api/v1/rules", lan(WRITER), rule("new-one"))).statusCode, 201);
  const dup = await call(h.app, "POST", "/api/v1/rules", lan(WRITER), rule("new-one"));
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error.code, "RULE_EXISTS");
  assert.equal((await call(h.app, "POST", "/api/v1/rules", lan(WRITER), rule("new-one"))).statusCode, 409);
  assert.equal((await call(h.app, "POST", "/api/v1/rules", lan(WRITER), { name: "no id" })).statusCode, 422);
});

test("DELETE removes the rule and its file, and is refused for an unknown id", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/gone", lan(WRITER), rule("gone"));
  const res = await call(h.app, "DELETE", "/api/v1/rules/gone", lan(WRITER));
  assert.equal(res.statusCode, 200);
  assert.equal(existsSync(join(h.dir, "gone.json")), false);
  assert.equal((await call(h.app, "DELETE", "/api/v1/rules/gone", lan(WRITER))).json().error.code, "RULE_NOT_FOUND");
});

// ---------------------------------------------------------------- auth matrix for edits

test("edits need the LAN and rules:write: the auth matrix", async () => {
  const h = harness({ apiKey: API_KEY });
  const body = rule("matrix");
  const cases: Array<[string, Who, number, string | undefined]> = [
    ["writer off the LAN", remote(WRITER), 403, "lan_only"],
    ["writer on the LAN", lan(WRITER), 201, undefined],
    ["operator on the LAN (operate is not write)", lan(OPERATOR), 403, "FORBIDDEN"],
    ["viewer on the LAN (read only)", lan(VIEWER), 403, "FORBIDDEN"],
    ["anonymous on the LAN (no rights)", lan(), 403, "FORBIDDEN"],
    ["anonymous off the LAN", remote(), 403, "lan_only"],
    ["API key on the LAN", { ip: LAN_IP, key: API_KEY }, 200, undefined],
    ["API key off the LAN", { ip: REMOTE_IP, key: API_KEY }, 403, "lan_only"],
    ["wrong API key on the LAN", { ip: LAN_IP, key: "nope" }, 403, "FORBIDDEN"],
  ];
  for (const [label, who, status, code] of cases) {
    const res = await call(h.app, "PUT", "/api/v1/rules/matrix", who, body);
    assert.equal(res.statusCode, status, label);
    if (code) assert.equal(res.json().error.code, code, label);
  }
});

test("delete follows the same rule: LAN and rules:write", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/del-me", lan(WRITER), rule("del-me"));
  assert.equal((await call(h.app, "DELETE", "/api/v1/rules/del-me", remote(WRITER))).json().error.code, "lan_only");
  assert.equal((await call(h.app, "DELETE", "/api/v1/rules/del-me", lan(OPERATOR))).json().error.code, "FORBIDDEN");
  assert.equal((await call(h.app, "DELETE", "/api/v1/rules/del-me", lan(ADMIN))).statusCode, 200, "admin implies write");
});

test("create (POST) follows the same rule", async () => {
  const h = harness();
  assert.equal((await call(h.app, "POST", "/api/v1/rules", remote(WRITER), rule("p-off"))).statusCode, 403);
  assert.equal((await call(h.app, "POST", "/api/v1/rules", lan(OPERATOR), rule("p-op"))).statusCode, 403);
});

// ---------------------------------------------------------------- live and armed

test("mode live and armed true need rules:admin on the LAN; a writer may save dry", async () => {
  const h = harness();
  const live = rule("go-live", { mode: "live" });
  const armed = rule("go-armed", { mode: "live", armed: true });

  const writerLive = await call(h.app, "PUT", "/api/v1/rules/go-live", lan(WRITER), live);
  assert.equal(writerLive.statusCode, 403);
  assert.equal(writerLive.json().error.code, "FORBIDDEN");
  assert.equal((await call(h.app, "PUT", "/api/v1/rules/go-armed", lan(WRITER), armed)).statusCode, 403);

  assert.equal((await call(h.app, "PUT", "/api/v1/rules/go-live", remote(ADMIN), live)).json().error.code, "lan_only");

  const dryWriter = await call(h.app, "PUT", "/api/v1/rules/go-live", lan(WRITER), rule("go-live", { mode: "dry", armed: false }));
  assert.equal(dryWriter.statusCode, 201, "a writer may save in dry with armed false");

  const adminLive = await call(h.app, "PUT", "/api/v1/rules/go-live", lan(ADMIN), live);
  assert.equal(adminLive.statusCode, 200);
  assert.equal(adminLive.json().mode, "live");
  const adminArmed = await call(h.app, "PUT", "/api/v1/rules/go-armed", lan(ADMIN), armed);
  assert.equal(adminArmed.statusCode, 201);
  assert.equal(adminArmed.json().armed, true);
});

test("the API key holds every rules right on the LAN, live and armed included", async () => {
  const h = harness({ apiKey: API_KEY });
  const res = await call(h.app, "POST", "/api/v1/rules", { ip: LAN_IP, key: API_KEY }, rule("by-key", { mode: "live", armed: true }));
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().armed, true);
});

// ---------------------------------------------------------------- enable and disable

test("disable with for: operate, allowed off the LAN, and enable brings it back", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"));

  const disabled = await call(h.app, "POST", "/api/v1/rules/stream-down/disable", remote(OPERATOR), { for: "30m" });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().enabled, false);
  assert.ok(disabled.json().state.disabledUntil, "a temporary disable carries its expiry");
  assert.equal(h.engine.getRuleState("stream-down")?.enabled, false);

  const enabled = await call(h.app, "POST", "/api/v1/rules/stream-down/enable", remote(OPERATOR));
  assert.equal(enabled.statusCode, 200, "operate may undo a temporary disable from off the LAN");
  assert.equal(h.engine.getRuleState("stream-down")?.enabled, true);
});

test("disable and enable record the actor in the audit log", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"));
  await call(h.app, "POST", "/api/v1/rules/stream-down/disable", remote(OPERATOR), { until: new Date(Date.now() + 3_600_000).toISOString() });
  const entries = h.audit.read(10, { ruleId: "stream-down", kind: "disabled" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.detail["actor"], "Operator");
});

test("enable and disable bodies are checked: bad durations, both for and until, for on enable, past until", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"));
  const url = "/api/v1/rules/stream-down/disable";
  assert.equal((await call(h.app, "POST", url, lan(OPERATOR), { for: "soon" })).json().error.code, "invalid_request");
  assert.equal((await call(h.app, "POST", url, lan(OPERATOR), { for: "30m", until: "2030-01-01T00:00:00Z" })).statusCode, 400);
  assert.equal((await call(h.app, "POST", url, lan(OPERATOR), { until: "2001-01-01T00:00:00Z" })).statusCode, 400);
  assert.equal((await call(h.app, "POST", "/api/v1/rules/stream-down/enable", lan(OPERATOR), { for: "5m" })).statusCode, 400);
  assert.equal((await call(h.app, "POST", "/api/v1/rules/nope/disable", lan(OPERATOR))).statusCode, 404);
});

test("anonymous and viewer callers cannot toggle a rule", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/stream-down", lan(WRITER), rule("stream-down"));
  assert.equal((await call(h.app, "POST", "/api/v1/rules/stream-down/disable", remote())).json().error.code, "FORBIDDEN");
  assert.equal((await call(h.app, "POST", "/api/v1/rules/stream-down/disable", remote(VIEWER))).json().error.code, "FORBIDDEN");
});

test("re-enabling a rule that is off for good is a permanent edit: rules:write on the LAN", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/off-for-good", lan(WRITER), rule("off-for-good", { enabled: false }));

  const remoteEnable = await call(h.app, "POST", "/api/v1/rules/off-for-good/enable", remote(OPERATOR));
  assert.equal(remoteEnable.statusCode, 403);
  assert.equal(remoteEnable.json().error.code, "lan_only");
  const lanOperatorEnable = await call(h.app, "POST", "/api/v1/rules/off-for-good/enable", lan(OPERATOR));
  assert.equal(lanOperatorEnable.json().error.code, "FORBIDDEN");

  const temporary = await call(h.app, "POST", "/api/v1/rules/off-for-good/disable", remote(OPERATOR), { for: "10m" });
  assert.equal(temporary.statusCode, 409, "a temporary disable would switch it back on");
  assert.equal(temporary.json().error.code, "RULE_DISABLED");

  assert.equal((await call(h.app, "POST", "/api/v1/rules/off-for-good/enable", lan(WRITER))).statusCode, 200);
});

// ---------------------------------------------------------------- tag groups

test("tag group: disable every rule with a tag, enable them back, and leave other rules alone", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/svc-a", lan(WRITER), rule("svc-a", { tags: ["service"] }));
  await call(h.app, "PUT", "/api/v1/rules/svc-b", lan(WRITER), rule("svc-b", { tags: ["service"] }));
  await call(h.app, "PUT", "/api/v1/rules/other", lan(WRITER), rule("other"));

  const off = await call(h.app, "POST", "/api/v1/rules/disable?tag=service", remote(OPERATOR), { for: "1h" });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(off.json().rules.map((r: { id: string }) => r.id), ["svc-a", "svc-b"]);
  assert.equal(h.engine.getRuleState("svc-a")?.enabled, false);
  assert.equal(h.engine.getRuleState("svc-b")?.enabled, false);
  assert.equal(h.engine.getRuleState("other")?.enabled, true);

  assert.equal((await call(h.app, "POST", "/api/v1/rules/enable?tag=service", remote(OPERATOR))).statusCode, 200);
  assert.equal(h.engine.getRuleState("svc-a")?.enabled, true);

  assert.equal((await call(h.app, "POST", "/api/v1/rules/disable?tag=missing", remote(OPERATOR))).statusCode, 404);
  assert.equal((await call(h.app, "POST", "/api/v1/rules/disable?tag=Not%20Valid", remote(OPERATOR))).statusCode, 400);
  assert.equal((await call(h.app, "POST", "/api/v1/rules/disable", remote(OPERATOR))).statusCode, 400, "tag is required");
  assert.equal((await call(h.app, "POST", "/api/v1/rules/disable?tag=service", remote())).json().error.code, "FORBIDDEN");
});

test("tag group is all or nothing: a permanent enable from off the LAN changes nothing", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/maint-a", lan(WRITER), rule("maint-a", { tags: ["maint"], enabled: false }));
  await call(h.app, "PUT", "/api/v1/rules/maint-b", lan(WRITER), rule("maint-b", { tags: ["maint"] }));
  await call(h.app, "POST", "/api/v1/rules/maint-b/disable", remote(OPERATOR));

  const refused = await call(h.app, "POST", "/api/v1/rules/enable?tag=maint", remote(OPERATOR));
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.json().error.code, "lan_only");
  assert.equal(h.engine.getRuleState("maint-b")?.enabled, false, "nothing was changed");

  const timed = await call(h.app, "POST", "/api/v1/rules/disable?tag=maint", remote(OPERATOR), { for: "5m" });
  assert.equal(timed.statusCode, 409, "a temporary disable reaches a rule that is off for good");
  assert.equal(h.engine.getRuleState("maint-b")?.disabledUntil, null, "no temporary disable was started");
});

// ---------------------------------------------------------------- audit

test("every successful change is audited with the actor", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/audited", lan(WRITER), rule("audited"));
  await call(h.app, "POST", "/api/v1/rules/audited/disable", remote(OPERATOR), { for: "2m" });
  await call(h.app, "DELETE", "/api/v1/rules/audited", lan(ADMIN));

  const saved = h.audit.read(10, { ruleId: "audited", kind: "saved" });
  assert.equal(saved[0]?.detail["actor"], "Writer");
  assert.equal(saved[0]?.detail["created"], true);
  assert.equal(h.audit.read(10, { ruleId: "audited", kind: "disabled" })[0]?.detail["actor"], "Operator");
  assert.equal(h.audit.read(10, { ruleId: "audited", kind: "deleted" })[0]?.detail["actor"], "Admin");
});

test("an anonymous change is recorded as unknown, or as the x-actor label when one is sent", async () => {
  const h = harness({ apiKey: API_KEY });
  const res = await call(h.app, "PUT", "/api/v1/rules/labelled", { ip: LAN_IP, key: API_KEY, actor: "pitimer" }, rule("labelled"));
  assert.equal(res.statusCode, 201);
  const entry = h.audit.read(1, { ruleId: "labelled", kind: "saved" })[0];
  assert.equal(entry?.detail["actor"], "pitimer");
});

// ---------------------------------------------------------------- rights presets

test("rules rights in the presets: operator gets operate only, admin everything", () => {
  const operator = rightsForGroups(GROUP_RIGHTS, ["operators"]);
  assert.equal(hasRight(operator, "rules", "operate"), true);
  assert.equal(hasRight(operator, "rules", "write"), false);
  assert.equal(hasRight(operator, "rules", "admin"), false);
  const writer = rightsForGroups(GROUP_RIGHTS, ["writers"]);
  assert.equal(hasRight(writer, "rules", "write"), true);
  assert.equal(hasRight(writer, "rules", "operate"), false);
  const admin = rightsForGroups(GROUP_RIGHTS, ["admins"]);
  assert.equal(hasRight(admin, "rules", "admin"), true);
  assert.equal(hasRight(admin, "rules", "write"), true);
});

// ---------------------------------------------------------------- calls forwarded by the picontrol UI listeners

/**
 * A call the UI forward makes: in-process, with the gateway's API key attached (ui-setup.ts), the process-local forward
 * secret, the listener role and the admin flag. Off the LAN (127.0.0.1) like the real forward; lan comes from the role.
 */
function forwarded(app: FastifyInstance, method: string, url: string, role: "lan" | "relay", options: { admin?: boolean } = {}, payload?: unknown) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${API_KEY}`,
    [UI_FORWARD_HEADER]: UI_FORWARD_TOKEN,
    [UI_ROLE_HEADER]: role,
  };
  if (options.admin) headers[UI_ADMIN_HEADER] = "1";
  return app.inject({ method: method as "GET", url, remoteAddress: "127.0.0.1", headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

test("a forwarded call with the API key grants nothing; a LAN forward may save dry rules but not live or armed", async () => {
  const h = harness({ apiKey: API_KEY });
  await call(h.app, "PUT", "/api/v1/rules/fwd-edit", lan(WRITER), rule("fwd-edit"));

  // LAN UI forward: rules:write on the LAN, so a dry replace and a dry create are saved.
  const put = await forwarded(h.app, "PUT", "/api/v1/rules/fwd-edit", "lan", {}, rule("fwd-edit", { name: "Renamed" }));
  assert.equal(put.statusCode, 200, "dry replace from the LAN UI");
  const create = await forwarded(h.app, "POST", "/api/v1/rules", "lan", {}, rule("fwd-new"));
  assert.equal(create.statusCode, 201, "dry create from the LAN UI");
  assert.equal(h.store.get("fwd-new")?.mode, "dry");

  // Going live or armed still needs the admin flag, which the forward does not have here.
  const live = await forwarded(h.app, "PUT", "/api/v1/rules/fwd-edit", "lan", {}, rule("fwd-edit", { mode: "live", armed: true }));
  assert.equal(live.statusCode, 403, "live and armed");
  assert.equal(live.json().error.code, "FORBIDDEN");
  assert.equal(h.store.get("fwd-edit")?.mode, "dry", "nothing live was saved");
  assert.equal(h.store.get("fwd-edit")?.name, "Renamed");

  // Off the LAN (relay listener) nothing is saved.
  const relay = await forwarded(h.app, "PUT", "/api/v1/rules/fwd-edit", "relay", {}, rule("fwd-edit", { name: "Off LAN" }));
  assert.equal(relay.statusCode, 403, "edit from the relay listener");
  assert.equal(h.store.get("fwd-edit")?.name, "Renamed");
});

test("a forwarded call off the LAN cannot permanently enable a rule", async () => {
  const h = harness({ apiKey: API_KEY });
  await call(h.app, "PUT", "/api/v1/rules/fwd-off", lan(WRITER), rule("fwd-off", { enabled: false }));
  const permanent = await forwarded(h.app, "POST", "/api/v1/rules/fwd-off/enable", "relay");
  assert.equal(permanent.statusCode, 403, "permanent enable is an edit");
  assert.equal(permanent.json().error.code, "lan_only");
  assert.equal(h.store.get("fwd-off")?.enabled, false);
});

test("a forwarded admin (LAN listener admin flag) may edit; the flag is the only source of rules:admin", async () => {
  const h = harness({ apiKey: API_KEY });
  const res = await forwarded(h.app, "PUT", "/api/v1/rules/fwd-admin", "lan", { admin: true }, rule("fwd-admin", { mode: "live", armed: true }));
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().armed, true);
});

test("a forwarded operate can disable with for, read the list, state and log, and enable a temporary disable", async () => {
  const h = harness({ apiKey: API_KEY });
  await call(h.app, "PUT", "/api/v1/rules/fwd-op", lan(WRITER), rule("fwd-op"));

  const off = await forwarded(h.app, "POST", "/api/v1/rules/fwd-op/disable", "lan", {}, { for: "30m" });
  assert.equal(off.statusCode, 200);
  assert.ok(off.json().state.disabledUntil);
  assert.equal((await forwarded(h.app, "GET", "/api/v1/rules", "lan")).statusCode, 200);
  assert.equal((await forwarded(h.app, "GET", "/api/v1/rules/fwd-op", "lan")).statusCode, 200);
  assert.equal((await forwarded(h.app, "GET", "/api/v1/rules/fwd-op/state", "lan")).statusCode, 200);
  assert.equal((await forwarded(h.app, "GET", "/api/v1/rules/log?limit=5", "lan")).statusCode, 200);
  assert.equal((await forwarded(h.app, "POST", "/api/v1/rules/fwd-op/enable", "lan")).statusCode, 200);
  assert.equal(h.engine.getRuleState("fwd-op")?.enabled, true);
});

test("a forwarded relay call (off the LAN) toggles but cannot edit", async () => {
  const h = harness({ apiKey: API_KEY });
  await call(h.app, "PUT", "/api/v1/rules/fwd-relay", lan(WRITER), rule("fwd-relay"));
  assert.equal((await forwarded(h.app, "POST", "/api/v1/rules/fwd-relay/disable", "relay", {}, { for: "10m" })).statusCode, 200);
  assert.equal((await forwarded(h.app, "POST", "/api/v1/rules/fwd-relay/enable", "relay")).statusCode, 200);
  assert.equal((await forwarded(h.app, "PUT", "/api/v1/rules/fwd-relay", "relay", {}, rule("fwd-relay"))).json().error.code, "lan_only");
  assert.equal((await forwarded(h.app, "POST", "/api/v1/rules", "relay", {}, rule("fwd-relay-new"))).json().error.code, "lan_only");
  assert.equal((await forwarded(h.app, "POST", "/api/v1/rules/fwd-relay/test", "relay", {}, { replay: true })).statusCode, 200, "dry run is read-level");
});

test("the forward secret and role headers without the secret grant nothing: a remote client cannot fake the forward", async () => {
  const h = harness();
  await call(h.app, "PUT", "/api/v1/rules/fake", lan(WRITER), rule("fake"));
  const res = await h.app.inject({
    method: "POST",
    url: "/api/v1/rules/fake/disable",
    remoteAddress: REMOTE_IP,
    headers: { [UI_ROLE_HEADER]: "lan", [UI_ADMIN_HEADER]: "1" },
    payload: {},
  });
  assert.equal(res.json().error.code, "FORBIDDEN", "no forward secret, so the role headers grant no operate and no admin");
});
