/**
 * Event rules HTTP API (bite 6), under /api/v1/rules.
 *
 * Reads (list, get, state, log, validate) and dry runs (test, bite 7) are open, like the gateway's other reads. A dry run
 * never runs an action or changes state.
 *
 * Edits (PUT, POST, DELETE /rules/:id) need the caller on the LAN (the same decision as dsp-caller.ts) and the
 * `rules:write` right. Setting `mode: "live"` or `armed: true` also needs `rules:admin`, so a writer can save a rule
 * in `dry` with `armed` false and nothing more.
 *
 * Enable and disable need `rules:operate` and may be called from off the LAN, because they only change timing or
 * reduce what runs. A disable is always allowed for operate. An enable is allowed for operate only when the rule's
 * persisted `enabled` is true, that is, when it is just temporarily disabled. Re-enabling a rule that is off for good
 * is a permanent edit and needs rules:write on the LAN.
 *
 * Who is calling comes from createRulesCaller: a verified Tunnus user (their groups mapped through
 * PIGATEWAY_OIDC_GROUP_RIGHTS, and the gateway's admin group counts as rules:admin), the API key (every rules right),
 * and the LAN decision. A call forwarded by the picontrol UI listeners holds rules:operate, plus rules:write on the LAN
 * listener, and rules:admin when the LAN listener marks it admin; the API key that the forward attaches grants nothing there. The audit actor is the
 * verified name when there is one, else the x-actor header that other routes also read, else "unknown".
 *
 * Without a rules service the routes answer 503 RULES_NOT_CONFIGURED (registerRulesRoutes with no dependencies).
 * Errors use the gateway's { error: { code, message } } shape.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { OidcUser } from "../auth/oidc.js";
import { hasRight, rightsForGroups, type GroupRights, type Level } from "../auth/rights.js";
import { dspCaller, isUiForward } from "../pisound/dsp-caller.js";
import type { AuditLog, AuditFilter } from "./audit.js";
import { RULE_AUDIT_KINDS, type RuleAuditKind, type RuleRuntimeState, type RulesEngine } from "./engine.js";
import { validateRule } from "./schema.js";
import { parseDryRunInput } from "./dry-run.js";
import type { RulesService } from "./service.js";
import { isSafeRuleId, type RuleStore } from "./store.js";
import { parseDuration, type Rule } from "./types.js";

/** Who is calling a rules route, decided by the gateway. */
export interface RulesCaller {
  /** The request came in on the LAN (dspCaller's decision). */
  lan: boolean;
  /** Recorded in the audit log and on the bus event for every change. */
  actor: string;
  /** The caller's rights, e.g. "rules:write". `rules:admin` covers every rules level. */
  rights: ReadonlySet<string>;
}

export type RulesCallerResolver = (request: FastifyRequest) => RulesCaller;

export interface RulesRoutesDeps {
  service: RulesService;
  store: RuleStore;
  engine: RulesEngine;
  audit: AuditLog;
  caller: RulesCallerResolver;
}

export interface RulesCallerOptions {
  /** PIGATEWAY_AUTH_ALLOWED_HOSTS: the LAN address list. */
  authAllowedHosts?: string[] | undefined;
  /** PIGATEWAY_API_KEY. A caller presenting it holds every rules right (it is the gateway's own write key). */
  apiKey?: string | undefined;
  /** PIGATEWAY_OIDC_GROUP_RIGHTS, parsed. */
  groupRights: GroupRights;
}

const TAG_PATTERN = /^[a-z0-9-]{1,32}$/;
const DEFAULT_LOG_LIMIT = 100;
const MAX_LOG_LIMIT = 500;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

function invalid(reply: FastifyReply, message: string) {
  return fail(reply, 400, "invalid_request", message);
}

/** The secret a caller presented, as a bearer token or the x-api-key header. */
function presentedKey(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim();
  const key = request.headers["x-api-key"];
  return typeof key === "string" ? key.trim() : undefined;
}

function sameSecret(given: string | undefined, secret: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Builds the caller resolver used by app.ts. Reads nothing from client headers except the x-actor label. */
export function createRulesCaller(options: RulesCallerOptions): RulesCallerResolver {
  return (request) => {
    const dsp = dspCaller(request, options.authAllowedHosts);
    const rights = new Set<string>();
    const label = request.headers["x-actor"];
    const headerActor = typeof label === "string" && label.trim() ? label.trim() : undefined;
    const user = (request as unknown as { user?: OidcUser }).user;
    let actor = headerActor ?? "unknown";
    if (isUiForward(request)) {
      // The picontrol UI forward runs the call in-process and attaches the gateway's API key (ui-setup.ts). That key
      // must not grant rules:admin here: a UI call holds rules:operate, and rules:admin only via dspCaller's admin flag below.
      rights.add("rules:operate");
      // A LAN UI call (the LAN listener's role "lan") may also save rules: create and replace go through the LAN check
      // and the same editor rules as the API, so it cannot set live or armed without the admin flag below.
      if (dsp.lan) rights.add("rules:write");
      actor = headerActor ?? "picontrol-ui";
    } else if (user) {
      for (const right of rightsForGroups(options.groupRights, user.groups)) rights.add(right);
      actor = user.name || user.email || user.sub;
    } else if (options.apiKey !== undefined && sameSecret(presentedKey(request), options.apiKey)) {
      rights.add("rules:admin");
      actor = headerActor ?? "api-key";
    }
    // dspCaller's admin: the gateway's admin group (Tunnus user), or on the UI forward the LAN listener's admin flag.
    if (dsp.admin) rights.add("rules:admin");
    return { lan: dsp.lan, actor, rights };
  };
}

/** Refuses the request (and sends the 403) when the caller is off the LAN or lacks the level. Returns true when refused. */
function refused(reply: FastifyReply, caller: RulesCaller, need: { lan: boolean; level: Level | null }): boolean {
  if (need.lan && !caller.lan) {
    void reply.code(403).send({ error: { code: "lan_only", message: "Rule edits are only accepted on the LAN" } });
    return true;
  }
  if (need.level !== null && !hasRight(caller.rights, "rules", need.level)) {
    void reply.code(403).send({ error: { code: "FORBIDDEN", message: `This needs the rules:${need.level} right` } });
    return true;
  }
  return false;
}

/** Setting a rule live or armed is an admin act. */
const wantsLive = (body: unknown): boolean => isObject(body) && (body["mode"] === "live" || body["armed"] === true);

interface ToggleOptions {
  for?: string | undefined;
  until?: number | undefined;
}

/** Reads the optional {for} or {until} of an enable or disable. `timing` is false for enable, which takes neither. */
function readToggle(body: unknown, timing: boolean): { ok: true; options: ToggleOptions } | { ok: false; message: string } {
  if (body === undefined || body === null) return { ok: true, options: {} };
  if (!isObject(body)) return { ok: false, message: "body must be a JSON object" };
  const forValue = body["for"];
  const untilValue = body["until"];
  if (!timing && (forValue !== undefined || untilValue !== undefined)) {
    return { ok: false, message: "for and until apply to disable only" };
  }
  if (forValue !== undefined && untilValue !== undefined) return { ok: false, message: "give either for or until, not both" };
  if (forValue !== undefined) {
    if (typeof forValue !== "string" || parseDuration(forValue) === null) {
      return { ok: false, message: 'for must be a duration such as "30m", "20s" or "2h"' };
    }
    return { ok: true, options: { for: forValue } };
  }
  if (untilValue !== undefined) {
    const ms = typeof untilValue === "number" ? untilValue : typeof untilValue === "string" ? Date.parse(untilValue) : NaN;
    if (!Number.isFinite(ms)) return { ok: false, message: "until must be an ISO time" };
    if (ms <= Date.now()) return { ok: false, message: "until must be in the future" };
    return { ok: true, options: { until: ms } };
  }
  return { ok: true, options: {} };
}

/** Registers the rules routes. Pass no dependencies to answer 503 RULES_NOT_CONFIGURED on every rules route. */
export function registerRulesRoutes(app: FastifyInstance, deps: RulesRoutesDeps | undefined): void {
  if (!deps) {
    const off = async (_request: FastifyRequest, reply: FastifyReply) =>
      reply.code(503).send({ error: { code: "RULES_NOT_CONFIGURED", message: "Event rules are off: set PIGATEWAY_RULES_DIR" } });
    const routes: Array<[string, string]> = [
      ["GET", "/api/v1/rules"],
      ["POST", "/api/v1/rules"],
      ["GET", "/api/v1/rules/log"],
      ["POST", "/api/v1/rules/validate"],
      ["POST", "/api/v1/rules/enable"],
      ["POST", "/api/v1/rules/disable"],
      ["POST", "/api/v1/rules/test"],
      ["GET", "/api/v1/rules/:id"],
      ["PUT", "/api/v1/rules/:id"],
      ["DELETE", "/api/v1/rules/:id"],
      ["GET", "/api/v1/rules/:id/state"],
      ["POST", "/api/v1/rules/:id/enable"],
      ["POST", "/api/v1/rules/:id/disable"],
      ["POST", "/api/v1/rules/:id/test"],
    ];
    for (const [method, url] of routes) app.route({ method: method as "GET", url, handler: off });
    return;
  }

  const { service, store, engine, audit, caller } = deps;

  const summary = (rule: Rule) => ({
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    mode: rule.mode,
    armed: rule.armed,
    tags: rule.tags,
    state: engine.getRuleState(rule.id) ?? null,
  });

  /**
   * Checks an edit: LAN and rules:write, plus rules:admin when the body sets live or armed. Returns the caller, or
   * null after the 403 has been sent.
   */
  const editor = (request: FastifyRequest, reply: FastifyReply, body: unknown): RulesCaller | null => {
    const who = caller(request);
    if (refused(reply, who, { lan: true, level: "write" })) return null;
    if (wantsLive(body) && refused(reply, who, { lan: true, level: "admin" })) return null;
    return who;
  };

  /** Validates, applies, saves and audits a rule. `create` makes an existing id a conflict. */
  const save = (reply: FastifyReply, who: RulesCaller, body: unknown, id: string, create: boolean) => {
    const before = store.get(id);
    if (create && before !== undefined) return fail(reply, 409, "RULE_EXISTS", `a rule with id "${id}" already exists`);
    let result: ReturnType<RulesService["upsert"]>;
    try {
      result = service.upsert(body);
    } catch (err) {
      return fail(reply, 500, "RULE_SAVE_FAILED", errorText(err));
    }
    if (!result.ok) return fail(reply, 422, "RULE_INVALID", result.errors.join("; "));
    audit.append({
      at: new Date().toISOString(),
      ruleId: id,
      kind: "saved",
      detail: {
        actor: who.actor,
        created: before === undefined,
        before: before === undefined ? null : digest(before),
        after: digest(result.rule),
        mode: result.rule.mode,
        armed: result.rule.armed,
        enabled: result.rule.enabled,
      },
    });
    return reply.code(before === undefined ? 201 : 200).send(result.rule);
  };

  // GET /api/v1/rules: every rule with its runtime state.
  // actionsEnabled is the master switch (PIGATEWAY_RULES_ACT) as it applies now; false means action and http steps are audited only.
  app.get("/api/v1/rules", async () => ({ actionsEnabled: engine.actionsEnabled(), rules: store.list().map(summary) }));

  // POST /api/v1/rules: create. The id comes from the body and must not exist yet.
  app.post<{ Body: unknown }>("/api/v1/rules", async (request, reply) => {
    const who = editor(request, reply, request.body);
    if (!who) return reply;
    const id = isObject(request.body) ? request.body["id"] : undefined;
    if (typeof id !== "string") return fail(reply, 422, "RULE_INVALID", "rule.id: required");
    return save(reply, who, request.body, id, true);
  });

  // POST /api/v1/rules/validate: schema and safety checks only, nothing is saved. Read-only, open like the reads.
  app.post<{ Body: unknown }>("/api/v1/rules/validate", async (request, reply) => {
    const checked = validateRule(request.body);
    if (!checked.ok) return fail(reply, 422, "RULE_INVALID", checked.errors.join("; "));
    return { ok: true, rule: checked.rule };
  });

  // POST /api/v1/rules/test: dry run of an unsaved rule. The body is {rule, ...dry-run input}. The rule is validated
  // first (422 on any error, so a sound action is refused here too). Read-level, open off the LAN; nothing is saved
  // and no action runs.
  app.post<{ Body: unknown }>("/api/v1/rules/test", async (request, reply) => {
    const body = request.body;
    if (!isObject(body)) return invalid(reply, "body must be a JSON object with a rule");
    const { rule: ruleDoc, ...inputBody } = body;
    if (ruleDoc === undefined) return invalid(reply, "rule: required");
    const checked = validateRule(ruleDoc);
    if (!checked.ok) return fail(reply, 422, "RULE_INVALID", checked.errors.join("; "));
    const parsed = parseDryRunInput(inputBody);
    if (!parsed.ok) return invalid(reply, parsed.message);
    try {
      return engine.dryRun(checked.rule, parsed.input);
    } catch (err) {
      return fail(reply, 422, "RULE_INVALID", errorText(err));
    }
  });

  // POST /api/v1/rules/:id/test: dry run of a saved rule against one sample event or a replay of the event buffer.
  app.post<{ Params: { id: string }; Body: unknown }>("/api/v1/rules/:id/test", async (request, reply) => {
    const { id } = request.params;
    if (!isSafeRuleId(id)) return invalid(reply, "rule id: 1 to 64 of a-z, 0-9 and -");
    const parsed = parseDryRunInput(request.body);
    if (!parsed.ok) return invalid(reply, parsed.message);
    if (!store.get(id)) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${id}"`);
    if (!engine.getRuleState(id)) return fail(reply, 404, "RULE_NOT_LOADED", `rule "${id}" is saved but not loaded`);
    try {
      return engine.dryRun(id, parsed.input);
    } catch (err) {
      return fail(reply, 422, "RULE_INVALID", errorText(err));
    }
  });

  // GET /api/v1/rules/log: the audit log, newest first.
  app.get<{ Querystring: { limit?: string; ruleId?: string; kind?: string } }>("/api/v1/rules/log", async (request, reply) => {
    const { limit, ruleId, kind } = request.query;
    let max = DEFAULT_LOG_LIMIT;
    if (limit !== undefined) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LOG_LIMIT) return invalid(reply, `limit must be a whole number from 1 to ${MAX_LOG_LIMIT}`);
      max = n;
    }
    if (kind !== undefined && !(RULE_AUDIT_KINDS as readonly string[]).includes(kind)) {
      return invalid(reply, `kind must be one of ${RULE_AUDIT_KINDS.join(", ")}`);
    }
    const filter: AuditFilter = {
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(kind !== undefined ? { kind: kind as RuleAuditKind } : {}),
    };
    return { entries: audit.read(max, filter) };
  });

  // GET /api/v1/rules/:id
  app.get<{ Params: { id: string } }>("/api/v1/rules/:id", async (request, reply) => {
    const rule = store.get(request.params.id);
    if (!rule) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${request.params.id}"`);
    return rule;
  });

  // GET /api/v1/rules/:id/state: condition, pending timers, last fired, cooldown.
  app.get<{ Params: { id: string } }>("/api/v1/rules/:id/state", async (request, reply) => {
    const { id } = request.params;
    if (!store.get(id)) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${id}"`);
    const state = engine.getRuleState(id);
    if (!state) return fail(reply, 404, "RULE_NOT_LOADED", `rule "${id}" is saved but not loaded`);
    return state;
  });

  // PUT /api/v1/rules/:id: create or replace. The body's id must be the path's id.
  app.put<{ Params: { id: string }; Body: unknown }>("/api/v1/rules/:id", async (request, reply) => {
    const { id } = request.params;
    if (!isSafeRuleId(id)) return invalid(reply, "rule id: 1 to 64 of a-z, 0-9 and -");
    const who = editor(request, reply, request.body);
    if (!who) return reply;
    if (!isObject(request.body) || request.body["id"] !== id) {
      return fail(reply, 400, "ID_MISMATCH", "the rule's id in the body must match the id in the path");
    }
    return save(reply, who, request.body, id, false);
  });

  // DELETE /api/v1/rules/:id
  app.delete<{ Params: { id: string } }>("/api/v1/rules/:id", async (request, reply) => {
    const { id } = request.params;
    if (!isSafeRuleId(id)) return invalid(reply, "rule id: 1 to 64 of a-z, 0-9 and -");
    const who = caller(request);
    if (refused(reply, who, { lan: true, level: "write" })) return reply;
    const before = store.get(id);
    if (!before) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${id}"`);
    let removed: boolean;
    try {
      removed = service.remove(id);
    } catch (err) {
      return fail(reply, 500, "RULE_DELETE_FAILED", errorText(err));
    }
    if (!removed) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${id}"`);
    audit.append({ at: new Date().toISOString(), ruleId: id, kind: "deleted", detail: { actor: who.actor, before: digest(before) } });
    return { ok: true, id, deleted: true };
  });

  /** Enable or disable one rule. Shared by the /:id/enable and /:id/disable routes. */
  const toggleOne = async (request: FastifyRequest<{ Params: { id: string }; Body: unknown }>, reply: FastifyReply, enabled: boolean) => {
    const { id } = request.params;
    if (!isSafeRuleId(id)) return invalid(reply, "rule id: 1 to 64 of a-z, 0-9 and -");
    const parsed = readToggle(request.body, !enabled);
    if (!parsed.ok) return invalid(reply, parsed.message);
    const rule = store.get(id);
    if (!rule) return fail(reply, 404, "RULE_NOT_FOUND", `no rule "${id}"`);
    const who = caller(request);
    // Re-enabling a rule that is off for good (persisted enabled false) is a permanent edit.
    const permanentEnable = enabled && !rule.enabled;
    if (refused(reply, who, { lan: permanentEnable, level: permanentEnable ? "write" : "operate" })) return reply;
    const temporary = !enabled && (parsed.options.for !== undefined || parsed.options.until !== undefined);
    if (temporary && !rule.enabled) {
      return fail(reply, 409, "RULE_DISABLED", `rule "${id}" is off for good; enable it before a temporary disable`);
    }
    try {
      const state = service.setEnabled(id, enabled, { ...parsed.options, actor: who.actor });
      return { id, enabled, state: state ?? null };
    } catch (err) {
      return invalid(reply, errorText(err));
    }
  };

  // POST /api/v1/rules/:id/enable and /disable: operate, allowed off the LAN.
  app.post<{ Params: { id: string }; Body: unknown }>("/api/v1/rules/:id/enable", async (request, reply) => toggleOne(request, reply, true));
  app.post<{ Params: { id: string }; Body: unknown }>("/api/v1/rules/:id/disable", async (request, reply) => toggleOne(request, reply, false));

  /** Enable or disable every rule with a tag, all or nothing: the rights and timing are checked before any change. */
  const toggleTag = async (
    request: FastifyRequest<{ Querystring: { tag?: string }; Body: unknown }>,
    reply: FastifyReply,
    enabled: boolean
  ) => {
    const tag = request.query.tag;
    if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) return invalid(reply, "tag: required, 1 to 32 of a-z, 0-9 and -");
    const parsed = readToggle(request.body, !enabled);
    if (!parsed.ok) return invalid(reply, parsed.message);
    const rules = store.list().filter((rule) => rule.tags.includes(tag));
    if (rules.length === 0) return fail(reply, 404, "RULE_NOT_FOUND", `no rule has the tag "${tag}"`);
    const who = caller(request);
    const permanentEnable = enabled && rules.some((rule) => !rule.enabled);
    if (refused(reply, who, { lan: permanentEnable, level: permanentEnable ? "write" : "operate" })) return reply;
    const temporary = !enabled && (parsed.options.for !== undefined || parsed.options.until !== undefined);
    if (temporary && rules.some((rule) => !rule.enabled)) {
      return fail(reply, 409, "RULE_DISABLED", `a rule with tag "${tag}" is off for good; nothing was changed`);
    }
    const changed: Array<{ id: string; state: RuleRuntimeState | null }> = [];
    try {
      for (const rule of rules) {
        const state = service.setEnabled(rule.id, enabled, { ...parsed.options, actor: who.actor });
        changed.push({ id: rule.id, state: state ?? null });
      }
    } catch (err) {
      return fail(reply, 500, "RULE_TOGGLE_FAILED", `${errorText(err)}; ${changed.length} of ${rules.length} changed`);
    }
    return { tag, enabled, rules: changed };
  };

  // POST /api/v1/rules/enable?tag=... and /disable?tag=...
  app.post<{ Querystring: { tag?: string }; Body: unknown }>("/api/v1/rules/enable", async (request, reply) => toggleTag(request, reply, true));
  app.post<{ Querystring: { tag?: string }; Body: unknown }>("/api/v1/rules/disable", async (request, reply) => toggleTag(request, reply, false));
}
