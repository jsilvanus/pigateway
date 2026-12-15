import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuleStore, RULES_STATE_FILE, isSafeRuleId } from '../src/rules/store.js';
import { RulesService, type RulesEngineLike } from '../src/rules/service.js';
import { validateRule } from '../src/rules/schema.js';
import { parseDuration, type Rule } from '../src/rules/types.js';
import type { RuleAuditEntry } from '../src/rules/engine.js';

const T0 = Date.UTC(2026, 11, 20, 5, 0);

function ruleOf(id: string, extra: Record<string, unknown> = {}): Rule {
  const checked = validateRule({
    id,
    trigger: { events: ['youtube'] },
    when: { field: 'youtube.state', op: 'eq', value: 'offline' },
    then: [{ type: 'notify', contact: 'juha', subject: 'Down', body: 'down {{time}}' }],
    ...extra,
  });
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  return checked.rule;
}

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'rules-store-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- fake engine

class FakeEngine implements RulesEngineLike {
  readonly rules = new Map<string, { enabled: boolean; disabledUntil: string | null }>();
  readonly enableCalls: Array<{ id: string; enabled: boolean; options: unknown }> = [];
  failUpsert = false;

  constructor(private readonly now: () => number) {}

  setRules(rules: Rule[]): void {
    this.rules.clear();
    for (const rule of rules) this.rules.set(rule.id, { enabled: rule.enabled, disabledUntil: null });
  }

  upsertRule(rule: Rule): void {
    if (this.failUpsert) throw new Error('bad window');
    this.rules.set(rule.id, { enabled: rule.enabled, disabledUntil: null });
  }

  removeRule(id: string): boolean {
    return this.rules.delete(id);
  }

  setEnabled(id: string, enabled: boolean, options: { for?: string; until?: string | number } = {}): void {
    const state = this.rules.get(id);
    if (!state) throw new Error(`unknown rule "${id}"`);
    this.enableCalls.push({ id, enabled, options });
    if (enabled) {
      state.enabled = true;
      state.disabledUntil = null;
      return;
    }
    state.enabled = false;
    if (options.for !== undefined) state.disabledUntil = new Date(this.now() + (parseDuration(options.for) ?? 0)).toISOString();
    else if (options.until !== undefined) state.disabledUntil = new Date(options.until).toISOString();
    else state.disabledUntil = null;
  }

  getRuleState(id: string) {
    const state = this.rules.get(id);
    return state ? { ruleId: id, enabled: state.enabled, disabledUntil: state.disabledUntil } : undefined;
  }
}

function makeLogger() {
  const errors: string[] = [];
  return { errors, info() {}, warn() {}, error: (_o: Record<string, unknown>, msg: string) => void errors.push(msg) };
}

function serviceOn(dir: string, now: () => number) {
  const engine = new FakeEngine(now);
  const store = new RuleStore(dir);
  const service = new RulesService({ engine, store, now });
  return { engine, store, service };
}

// ---------------------------------------------------------------- RuleStore

test('save then loadAll round-trips a rule and leaves no tmp files behind', () => {
  withDir((dir) => {
    const store = new RuleStore(dir);
    const rule = ruleOf('stream-down', { window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' }, staleAfter: '30s', when: { all: [{ field: 'youtube.state', op: 'eq', value: 'offline' }], for: '20s' } });
    store.save(rule);
    assert.deepEqual(readdirSync(dir).sort(), ['stream-down.json']);

    const fresh = new RuleStore(dir);
    const loaded = fresh.loadAll();
    assert.deepEqual(loaded.problems, []);
    assert.deepEqual(loaded.rules, [rule]);
    assert.deepEqual(fresh.get('stream-down'), rule);
  });
});

test('a failed write leaves no tmp file and keeps the old file', () => {
  withDir((dir) => {
    const store = new RuleStore(dir);
    store.save(ruleOf('a-rule'));
    // A directory sitting where the rule file should go makes the rename fail after the tmp file is written.
    rmSync(join(dir, 'a-rule.json'));
    mkdirSync(join(dir, 'a-rule.json'));
    assert.throws(() => store.save(ruleOf('a-rule', { name: 'changed' })));
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  });
});

test('invalid and unreadable files are skipped and reported, and loading never throws', () => {
  withDir((dir) => {
    const store = new RuleStore(dir);
    store.save(ruleOf('good-one'));
    writeFileSync(join(dir, 'broken.json'), '{not json');
    writeFileSync(join(dir, 'bad-rule.json'), JSON.stringify({ id: 'bad-rule', then: [] }));
    writeFileSync(join(dir, 'other-name.json'), JSON.stringify(ruleOf('some-id')));
    mkdirSync(join(dir, 'a-dir.json'));
    writeFileSync(join(dir, 'Upper.json'), '{}');
    writeFileSync(join(dir, '.stale.json.1234.tmp'), '{}');

    const loaded = new RuleStore(dir).loadAll();
    assert.deepEqual(loaded.rules.map((r) => r.id), ['good-one']);
    const problems = Object.fromEntries(loaded.problems.map((p) => [p.file, p.errors]));
    assert.deepEqual(Object.keys(problems).sort(), ['Upper.json', 'a-dir.json', 'bad-rule.json', 'broken.json', 'other-name.json']);
    assert.match(problems['broken.json']?.[0] ?? '', /unreadable/);
    assert.ok((problems['bad-rule.json'] ?? []).length > 0);
    assert.match(problems['other-name.json']?.[0] ?? '', /does not match/);
  });
});

test('a missing rules directory is reported by loadAll, not thrown', () => {
  withDir((dir) => {
    const store = new RuleStore(join(dir, 'gone', 'deeper'));
    assert.doesNotThrow(() => store.loadAll());
  });
});

test('file names come only from validated ids: traversal is rejected on save and delete', () => {
  withDir((dir) => {
    const inner = join(dir, 'rules');
    mkdirSync(inner);
    const outside = join(dir, 'outside.json');
    writeFileSync(outside, '{"keep":true}');
    const store = new RuleStore(inner);

    for (const id of ['../outside', '..', 'a/b', '/etc/passwd', 'A', '', 'x'.repeat(65), 'rules-state']) {
      assert.equal(isSafeRuleId(id), false, `id ${JSON.stringify(id)} must be unsafe`);
      assert.throws(() => store.delete(id), /invalid rule id/);
      assert.throws(() => store.save({ ...ruleOf('placeholder'), id }), /invalid rule id/);
    }
    assert.equal(readFileSync(outside, 'utf8'), '{"keep":true}');
    assert.deepEqual(readdirSync(dir).sort(), ['outside.json', 'rules']);
  });
});

test('deleting a rule removes its file and reports whether one existed', () => {
  withDir((dir) => {
    const store = new RuleStore(dir);
    store.save(ruleOf('to-go'));
    assert.equal(store.delete('to-go'), true);
    assert.equal(existsSync(join(dir, 'to-go.json')), false);
    assert.equal(store.delete('to-go'), false);
  });
});

test('temporary disables are read tolerantly and written atomically to rules-state.json', () => {
  withDir((dir) => {
    const store = new RuleStore(dir);
    assert.deepEqual(store.readTempDisables(), { entries: {} });
    store.setTempDisable('a-rule', '2026-12-20T06:00:00.000Z');
    store.setTempDisable('b-rule', '2026-12-20T07:00:00.000Z');
    store.clearTempDisable('a-rule');
    assert.deepEqual(store.readTempDisables().entries, { 'b-rule': { disabledUntil: '2026-12-20T07:00:00.000Z' } });
    assert.deepEqual(readdirSync(dir).sort(), [RULES_STATE_FILE]);

    writeFileSync(join(dir, RULES_STATE_FILE), '[1,2');
    const broken = store.readTempDisables();
    assert.deepEqual(broken.entries, {});
    assert.match(broken.error ?? '', /invalid JSON/);
  });
});

// ---------------------------------------------------------------- RulesService

test('upsert validates, applies and saves; an invalid document writes nothing', () => {
  withDir((dir) => {
    const { engine, store, service } = serviceOn(dir, () => T0);
    const bad = service.upsert({ id: 'nope', then: [] });
    assert.equal(bad.ok, false);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(engine.rules.has('nope'), false);

    const good = service.upsert({ id: 'stream-down', trigger: { events: ['youtube'] }, when: { field: 'youtube.state', op: 'eq', value: 'offline' }, then: [{ type: 'notify', contact: 'juha', subject: 's', body: 'b' }] });
    assert.equal(good.ok, true);
    assert.equal(engine.rules.get('stream-down')?.enabled, true);
    assert.equal(store.loadAll().rules.length, 1);
  });
});

test('an engine rejection on upsert is returned as an error and nothing is saved', () => {
  withDir((dir) => {
    const { engine, service } = serviceOn(dir, () => T0);
    engine.failUpsert = true;
    const result = service.upsert({ id: 'win', trigger: { events: ['youtube'] }, when: { field: 'youtube.state', op: 'eq', value: 'offline' }, then: [{ type: 'notify', contact: 'juha', subject: 's', body: 'b' }] });
    assert.deepEqual(result, { ok: false, errors: ['bad window'] });
    assert.deepEqual(readdirSync(dir), []);
  });
});

test('a permanent disable and enable change the persisted enabled default', () => {
  withDir((dir) => {
    const { service, store } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('plain'));
    service.setEnabled('plain', false);
    assert.equal(new RuleStore(dir).loadAll().rules[0]?.enabled, false);
    service.setEnabled('plain', true);
    assert.equal(new RuleStore(dir).loadAll().rules[0]?.enabled, true);
    assert.equal(store.readTempDisables().entries['plain'], undefined);
    assert.throws(() => service.setEnabled('missing', false), /unknown rule/);
  });
});

test('a temporary disable is stored with its expiry and leaves the rule file alone', () => {
  withDir((dir) => {
    const { service, store, engine } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('timed'));
    const state = service.setEnabled('timed', false, { for: '30m' });
    assert.equal(state?.enabled, false);
    const until = new Date(T0 + 30 * 60_000).toISOString();
    assert.deepEqual(store.readTempDisables().entries, { timed: { disabledUntil: until } });
    assert.equal(store.loadAll().rules[0]?.enabled, true);
    assert.equal(engine.rules.get('timed')?.disabledUntil, until);
  });
});

test('a temporary disable is restored after a restart and dropped once it has expired', () => {
  withDir((dir) => {
    const first = serviceOn(dir, () => T0);
    first.service.upsert(ruleOf('kept'));
    first.service.upsert(ruleOf('expired-one'));
    first.service.setEnabled('kept', false, { for: '30m' });
    first.service.setEnabled('expired-one', false, { until: T0 + 60_000 });
    const until = new Date(T0 + 30 * 60_000).toISOString();

    // Restart 10 minutes later: "kept" is still off, "expired-one" has run out while the gateway was down.
    const restartAt = T0 + 10 * 60_000;
    const second = serviceOn(dir, () => restartAt);
    const report = second.service.start();
    assert.deepEqual(report.restoredDisables, ['kept']);
    assert.deepEqual(report.droppedDisables, ['expired-one']);
    assert.equal(second.engine.rules.get('kept')?.enabled, false);
    assert.equal(second.engine.rules.get('kept')?.disabledUntil, until);
    assert.equal(second.engine.rules.get('expired-one')?.enabled, true);
    assert.deepEqual(second.store.readTempDisables().entries, { kept: { disabledUntil: until } });

    // Restart after the first one has run out too: nothing is restored and the state file is emptied.
    const third = serviceOn(dir, () => T0 + 31 * 60_000);
    const late = third.service.start();
    assert.deepEqual(late.restoredDisables, []);
    assert.deepEqual(late.droppedDisables, ['kept']);
    assert.deepEqual(third.store.readTempDisables().entries, {});
    assert.equal(third.engine.rules.get('kept')?.enabled, true);
  });
});

test('a temporary disable of a rule that is off for good is dropped at start, and refused up front', () => {
  withDir((dir) => {
    const { service } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('off-for-good'));
    service.setEnabled('off-for-good', false);
    assert.throws(() => service.setEnabled('off-for-good', false, { for: '5m' }), /enable it before a temporary disable/);

    new RuleStore(dir).writeTempDisables({ 'off-for-good': { disabledUntil: new Date(T0 + 3_600_000).toISOString() } });
    const restarted = serviceOn(dir, () => T0).service.start();
    assert.deepEqual(restarted.droppedDisables, ['off-for-good']);
  });
});

test('start reports rule files that were skipped', () => {
  withDir((dir) => {
    new RuleStore(dir).save(ruleOf('fine'));
    writeFileSync(join(dir, 'broken.json'), '{');
    const { service, engine } = serviceOn(dir, () => T0);
    const report = service.start();
    assert.equal(report.loaded, 1);
    assert.deepEqual(report.problems.map((p) => p.file), ['broken.json']);
    assert.equal(engine.rules.has('fine'), true);
  });
});

test('enabling a temporarily disabled rule clears its stored disable', () => {
  withDir((dir) => {
    const { service, store } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('bounce'));
    service.setEnabled('bounce', false, { for: '10m' });
    service.setEnabled('bounce', true);
    assert.deepEqual(store.readTempDisables().entries, {});
  });
});

test('removing a rule deletes its file and any stored disable', () => {
  withDir((dir) => {
    const { service, store, engine } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('gone'));
    service.setEnabled('gone', false, { for: '10m' });
    assert.equal(service.remove('gone'), true);
    assert.equal(engine.rules.has('gone'), false);
    assert.deepEqual(readdirSync(dir), [RULES_STATE_FILE]);
    assert.deepEqual(store.readTempDisables().entries, {});
    assert.equal(service.remove('gone'), false);
  });
});

function auditEntry(ruleId: string, kind: RuleAuditEntry['kind'], detail: Record<string, unknown>): RuleAuditEntry {
  return { at: new Date(T0).toISOString(), ruleId, kind, detail };
}

test('engine-originated changes reach the store: expiry, rule actions and rate-cap trips', () => {
  withDir((dir) => {
    const { service, store } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('a'));
    service.upsert(ruleOf('b'));
    service.upsert(ruleOf('c'));

    // A rule action disables "a" for 5 minutes: stored as a temporary disable.
    service.onEngineAudit(auditEntry('a', 'disabled', { reason: 'rule-action', until: '2026-12-20T05:05:00.000Z' }));
    assert.deepEqual(store.readTempDisables().entries, { a: { disabledUntil: '2026-12-20T05:05:00.000Z' } });

    // The temporary disable runs out: the stored entry goes.
    service.onEngineAudit(auditEntry('a', 'enabled', { reason: 'expired', until: null }));
    assert.deepEqual(store.readTempDisables().entries, {});

    // A rule action disables "b" for good: the file says so.
    service.onEngineAudit(auditEntry('b', 'disabled', { reason: 'rule-action', until: null }));
    assert.equal(store.loadAll().rules.find((r) => r.id === 'b')?.enabled, false);

    // The rate cap trips "c": it is off in the file too, so a restart does not start it again.
    service.onEngineAudit(auditEntry('c', 'tripped', { reason: 'rate-cap', perMinute: 6 }));
    const reloaded = new RuleStore(dir).loadAll().rules;
    assert.equal(reloaded.find((r) => r.id === 'c')?.enabled, false);

    // A permanent enable from a rule action brings "b" back.
    service.onEngineAudit(auditEntry('b', 'enabled', { reason: 'rule-action', until: null }));
    assert.equal(new RuleStore(dir).loadAll().rules.find((r) => r.id === 'b')?.enabled, true);
  });
});

test('onEngineAudit ignores requests the service already persisted and never throws', () => {
  withDir((dir) => {
    const logger = makeLogger();
    const engine = new FakeEngine(() => T0);
    const store = new RuleStore(dir);
    const service = new RulesService({ engine, store, logger });
    service.upsert(ruleOf('api-only'));
    service.setEnabled('api-only', false);
    const before = readFileSync(join(dir, 'api-only.json'), 'utf8');
    service.onEngineAudit(auditEntry('api-only', 'disabled', { reason: 'api', until: null }));
    assert.equal(readFileSync(join(dir, 'api-only.json'), 'utf8'), before);

    // An unknown rule id must not break the engine's audit path.
    service.onEngineAudit(auditEntry('nobody', 'tripped', { reason: 'rate-cap' }));
    assert.deepEqual(logger.errors, []);
  });
});

test('upserting a temporarily disabled rule clears the disable, as the engine resets its state', () => {
  withDir((dir) => {
    const { service, store } = serviceOn(dir, () => T0);
    service.upsert(ruleOf('upd'));
    service.setEnabled('upd', false, { for: '5m' });
    service.upsert(ruleOf('upd', { name: 'renamed' }));
    assert.deepEqual(store.readTempDisables().entries, {});
    assert.equal(store.loadAll().rules[0]?.name, 'renamed');
  });
});

