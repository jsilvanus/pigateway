import test from 'node:test';
import assert from 'node:assert/strict';
import { RulesEngine, MAX_CHAIN_DEPTH, type RuleAuditEntry, type RulesBroker } from '../src/rules/engine.js';
import { validateRule } from '../src/rules/schema.js';
import type { Rule } from '../src/rules/types.js';
import type { GatewayEvent, RuleEventPayload } from '../src/events.js';

const S = 1_000;
const M = 60 * S;
// 2026-12-20 is a Sunday. 07:00 Helsinki (UTC+2 in winter) is 05:00 UTC.
const SUNDAY_0700_HEL = Date.UTC(2026, 11, 20, 5, 0);

// ---------------------------------------------------------------- fakes

class FakeBroker implements RulesBroker {
  private readonly listeners: Array<(event: GatewayEvent) => void> = [];
  readonly emitted: GatewayEvent[] = [];

  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  emit(event: GatewayEvent): void {
    this.emitted.push(event);
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Emits a bus event of any type. Payloads are loosely typed on purpose: tests pass small shapes. */
  send(type: string, data: unknown): void {
    this.emit({ type, data } as unknown as GatewayEvent);
  }

  ruleEvents(): RuleEventPayload[] {
    return this.emitted.flatMap((e) => (e.type === 'rule' ? [e.data] : []));
  }
}

class FakeClock {
  current: number;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;

  constructor(start: number) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.set(id, { at: this.current + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  pendingCount(): number {
    return this.timers.size;
  }

  /** Moves time forward, running every timer that comes due on the way, in due order. */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (next === undefined || timer.at < next.at)) next = { id, ...timer };
      }
      if (next === undefined) break;
      this.timers.delete(next.id);
      this.current = next.at;
      next.fn();
    }
    this.current = target;
  }
}

function fakeNotify() {
  const calls: Array<{ contact: string; subject: string; body: string }> = [];
  let failNext: string | undefined;
  return {
    calls,
    failNextWith(message: string) {
      failNext = message;
    },
    send(contact: string, subject: string, body: string): Promise<unknown> {
      if (failNext !== undefined) {
        const message = failNext;
        failNext = undefined;
        return Promise.reject(new Error(message));
      }
      calls.push({ contact, subject, body });
      return Promise.resolve({ ok: true });
    },
  };
}

function makeLogger() {
  const lines: Array<{ level: string; msg: string }> = [];
  const log = (level: string) => (_obj: Record<string, unknown>, msg: string) => {
    lines.push({ level, msg });
  };
  return { lines, info: log('info'), warn: log('warn'), error: log('error') };
}

function harness(options: { world?: unknown; rateCapPerMinute?: number } = {}) {
  const broker = new FakeBroker();
  const clock = new FakeClock(SUNDAY_0700_HEL);
  const notify = fakeNotify();
  const logger = makeLogger();
  const audit: RuleAuditEntry[] = [];
  const world = { value: options.world ?? { rundown: { phase: 'live' } } };
  const engine = new RulesEngine({
    broker,
    clock,
    notify,
    ctxWorld: () => world.value,
    logger,
    onAudit: (entry) => audit.push(entry),
    rateCapPerMinute: options.rateCapPerMinute,
  });
  return { broker, clock, notify, logger, audit, world, engine };
}

/** Builds a rule through validateRule so every test uses the same defaults as production. */
function rule(overrides: Record<string, unknown> & { id: string }): Rule {
  const result = validateRule({
    name: overrides.id,
    mode: 'live',
    trigger: { events: ['youtube'] },
    when: { field: 'youtube.state', op: 'eq', value: 'offline' },
    then: [{ type: 'notify', contact: 'juha', subject: 'Down', body: 'YouTube went offline {{time}} ({{rule}})' }],
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture rule invalid: ${result.errors.join('; ')}`);
  return result.rule;
}

const youtube = (state: string) => ['youtube', { state }] as const;

// ---------------------------------------------------------------- stream-down example

test('stream-down: offline for 20 s fires notify once, and recovery runs the else branch', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'stream-down',
      name: 'Stream down',
      when: {
        all: [
          { field: 'youtube.state', op: 'eq', value: 'offline' },
          { not: { field: 'world.rundown.phase', op: 'eq', value: 'idle' } },
        ],
        for: '20s',
      },
      then: [{ type: 'notify', contact: 'juha', subject: 'Stream is down', body: 'YouTube went offline {{time}}' }],
      else: [{ type: 'notify', contact: 'juha', subject: 'Stream is back', body: 'Recovered {{time}}' }],
    }),
  ]);

  h.broker.send(...youtube('offline'));
  h.clock.advance(10 * S);
  h.broker.send(...youtube('offline'));
  assert.equal(h.notify.calls.length, 0, 'not yet: 10 s is short of the 20 s requirement');

  h.clock.advance(10 * S);
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
  assert.equal(h.notify.calls[0]?.subject, 'Stream is down');
  assert.equal(h.notify.calls[0]?.body, 'YouTube went offline 2026-12-20T05:00:20.000Z');

  h.clock.advance(5 * M);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1, 'fires once per episode');

  h.broker.send(...youtube('online'));
  await h.engine.idle();
  assert.deepEqual(h.notify.calls.map((c) => c.subject), ['Stream is down', 'Stream is back']);
});

test('not-condition: a rundown in the idle phase blocks the rule, and the world is re-read on every evaluation', async () => {
  const h = harness({ world: { rundown: { phase: 'idle' } } });
  h.engine.setRules([
    rule({
      id: 'stream-down',
      when: {
        all: [
          { field: 'youtube.state', op: 'eq', value: 'offline' },
          { not: { field: 'world.rundown.phase', op: 'eq', value: 'idle' } },
        ],
      },
    }),
  ]);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0);

  h.world.value = { rundown: { phase: 'live' } };
  h.broker.send(...youtube('online'));
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
});

test('unknown never fires: a stale source makes its leaf unknown, and not(unknown) does not fire', async () => {
  const quietRule = () =>
    rule({
      id: 'quiet',
      trigger: { events: ['pisound'] },
      when: { not: { field: 'youtube.state', op: 'eq', value: 'offline' } },
      staleAfter: '30s',
    });

  const fresh = harness();
  fresh.engine.setRules([quietRule()]);
  fresh.broker.send('youtube', { state: 'online' });
  fresh.broker.send('pisound', { level: 1 });
  await fresh.engine.idle();
  assert.equal(fresh.notify.calls.length, 1, 'control: a fresh online feed satisfies not(offline)');

  const stale = harness();
  stale.engine.setRules([quietRule()]);
  stale.broker.send('youtube', { state: 'online' });
  stale.clock.advance(60 * S);
  stale.broker.send('pisound', { level: 1 });
  await stale.engine.idle();
  assert.equal(stale.notify.calls.length, 0, 'a 60 s old youtube event is past staleAfter: unknown, not true');
});

// ---------------------------------------------------------------- windows, cooldown

test('window: a condition that holds outside the window is suppressed, then fires when the window opens', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'service-only',
      window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' },
    }),
  ]);
  h.broker.send(...youtube('offline')); // Sunday 07:00 Helsinki: before the window
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0);
  assert.ok(h.audit.some((e) => e.kind === 'suppressed' && e.detail['reason'] === 'window'));

  h.clock.advance(90 * M); // 08:30 Helsinki
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
});

test('cooldown: a second firing inside the cooldown is suppressed and happens when the cooldown ends', async () => {
  const h = harness();
  h.engine.setRules([
    rule({ id: 'flap', cooldown: '10m', rearm: 'on-false', else: [] }),
  ]);
  h.broker.send(...youtube('offline'));
  h.clock.advance(1 * S);
  h.broker.send(...youtube('online'));
  h.clock.advance(1 * S);
  h.broker.send(...youtube('offline')); // second episode, still inside the cooldown
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
  assert.ok(h.audit.some((e) => e.kind === 'suppressed' && e.detail['reason'] === 'cooldown'));

  h.clock.advance(10 * M);
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 2);
});

// ---------------------------------------------------------------- modes and failures

test('dry mode runs no action: no notify, no emit, no rule toggle; the audit says would have run', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'dry-one',
      mode: 'dry',
      then: [
        { type: 'notify', contact: 'juha', subject: 'x', body: 'x' },
        { type: 'emit', data: { note: 'x' } },
        { type: 'rule', ruleId: 'other', enabled: false },
      ],
    }),
    rule({ id: 'other', trigger: { events: ['pisound'] }, when: { field: 'pisound.level', op: 'gt', value: 0 } }),
  ]);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0);
  assert.equal(h.broker.ruleEvents().filter((e) => e.actor !== undefined).length, 0, 'no tagged emit');
  assert.equal(h.engine.getRuleState('other')?.enabled, true, 'rule toggle not run');
  const wouldHaveRun = h.audit.filter((e) => e.kind === 'action' && e.detail['status'] === 'would-have-run');
  assert.equal(wouldHaveRun.length, 3);
  assert.ok(h.audit.some((e) => e.kind === 'fired' && e.ruleId === 'dry-one'), 'the firing itself is still audited');
});

test('action failure is caught and audited; later actions still run and nothing throws into the bus', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'fragile',
      then: [
        { type: 'notify', contact: 'juha', subject: 'x', body: 'x' },
        { type: 'emit', data: { after: 'failure' } },
      ],
    }),
  ]);
  h.notify.failNextWith('pinotify down');
  assert.doesNotThrow(() => h.broker.send(...youtube('offline')));
  await h.engine.idle();

  const failed = h.audit.find((e) => e.kind === 'action' && e.detail['status'] === 'failed');
  assert.equal(failed?.detail['error'], 'pinotify down');
  assert.ok(h.broker.ruleEvents().some((e) => e.ruleId === 'fragile' && e.actor === 'rule:fragile'), 'emit still ran');
  assert.equal(h.logger.lines.filter((l) => l.level === 'warn').length, 1);
});

test('with the master switch off (the default), action steps are not executed; they are audited as would-have-run with the gate', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'registry',
      then: [{ type: 'action', id: 'atem.cut', params: {} }],
    }),
  ]);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  const entry = h.audit.find((e) => e.kind === 'action' && e.detail['type'] === 'action');
  assert.equal(entry?.detail['status'], 'would-have-run');
  assert.equal(entry?.detail['gate'], 'master-off');
  assert.equal(h.broker.emitted.some((e) => e.type === 'action'), false);
});

// ---------------------------------------------------------------- loops

test('own-event loop: a rule ignores an event tagged with its own actor, but reacts to the same event from another rule', async () => {
  const h = harness();
  const matching = { field: 'rule.ruleId', op: 'eq', value: 'other' };
  h.engine.setRules([
    rule({
      id: 'loopy',
      trigger: { events: ['rule'] },
      when: matching,
      then: [{ type: 'emit', data: {} }],
    }),
    rule({
      id: 'listener',
      trigger: { events: ['rule'] },
      when: matching,
      then: [{ type: 'notify', contact: 'juha', subject: 'heard', body: 'x' }],
    }),
  ]);

  const payload = (actor: string): RuleEventPayload => ({
    ruleId: 'other', name: 'other', state: 'fired', at: '2026-12-20T05:00:00.000Z', actor,
  });
  // Tagged as loopy's own output: loopy skips it. listener is a different rule and does react.
  h.broker.emit({ type: 'rule', data: payload('rule:loopy') });
  await h.engine.idle();
  assert.equal(h.audit.filter((e) => e.ruleId === 'loopy' && e.kind === 'fired').length, 0, 'own tag ignored');
  assert.equal(h.notify.calls.length, 1, 'listener reacts to the foreign-tagged event');

  // Tagged by someone else: loopy handles it.
  h.broker.emit({ type: 'rule', data: payload('rule:someone-else') });
  await h.engine.idle();
  assert.equal(h.audit.filter((e) => e.ruleId === 'loopy' && e.kind === 'fired').length, 1, 'other tag is handled');
});

test('own-event loop, end to end: a rule that emits does not fire on its own emission', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'echo',
      trigger: { events: ['youtube', 'rule'] },
      when: { field: 'rule.actor', op: 'exists' },
      rearm: 'every-cooldown',
      cooldown: '1m',
      then: [{ type: 'emit', data: {} }],
    }),
  ]);
  // Seed a tagged event from some other rule; echo fires once and emits a tagged event of its own.
  h.broker.emit({ type: 'rule', data: { ruleId: 'x', name: 'x', state: 'fired', at: 'now', actor: 'rule:someone' } });
  await h.engine.idle();
  const echoed = h.broker.ruleEvents().filter((e) => e.actor === 'rule:echo');
  assert.equal(echoed.length, 1, 'exactly one emission, not a cascade');
  assert.equal(h.audit.filter((e) => e.kind === 'suppressed').length, 0);
});

test('depth cap: an event already at the max depth triggers no actions; one below it emits at depth+1', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'relay',
      trigger: { events: ['rule'] },
      when: { field: 'rule.ruleId', op: 'eq', value: 'upstream' },
      rearm: 'every-cooldown',
      cooldown: '0s',
      then: [{ type: 'emit', data: {} }],
    }),
  ]);
  const at = '2026-12-20T05:00:00.000Z';
  h.broker.emit({ type: 'rule', data: { ruleId: 'upstream', name: 'u', state: 'fired', at, actor: 'rule:src', depth: MAX_CHAIN_DEPTH } });
  await h.engine.idle();
  assert.equal(h.broker.ruleEvents().filter((e) => e.actor === 'rule:relay').length, 0);
  assert.ok(h.audit.some((e) => e.kind === 'suppressed' && e.detail['reason'] === 'chain-depth'));

  h.broker.emit({ type: 'rule', data: { ruleId: 'upstream', name: 'u', state: 'fired', at, actor: 'rule:src', depth: MAX_CHAIN_DEPTH - 1 } });
  await h.engine.idle();
  const relayed = h.broker.ruleEvents().filter((e) => e.actor === 'rule:relay');
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0]?.depth, MAX_CHAIN_DEPTH);
});

// ---------------------------------------------------------------- rate cap and enable/disable

test('rate cap: the seventh firing in a minute trips the rule, disables it and emits a tripped event', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'flappy',
      else: [{ type: 'notify', contact: 'juha', subject: 'back', body: 'x' }],
    }),
  ]);
  for (let i = 0; i < 6; i++) {
    h.broker.send(...youtube('offline'));
    h.clock.advance(S);
    h.broker.send(...youtube('online'));
    h.clock.advance(S);
  }
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 12, 'six firings and six recoveries');

  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  const state = h.engine.getRuleState('flappy');
  assert.equal(state?.tripped, true);
  assert.equal(state?.enabled, false);
  assert.ok(h.audit.some((e) => e.ruleId === 'flappy' && e.kind === 'tripped'));
  assert.ok(h.broker.ruleEvents().some((e) => e.ruleId === 'flappy' && e.state === 'tripped'));

  h.broker.send(...youtube('online'));
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 12, 'tripped rule stays quiet');
});

test('temporary disable re-enables the rule automatically when the time runs out', async () => {
  const h = harness();
  h.engine.setRules([rule({ id: 'ops' })]);
  h.engine.setEnabled('ops', false, { for: '30m' });
  assert.equal(h.engine.getRuleState('ops')?.enabled, false);
  assert.ok(h.engine.getRuleState('ops')?.disabledUntil);

  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0, 'disabled rules do not evaluate');

  h.clock.advance(29 * M);
  assert.equal(h.engine.getRuleState('ops')?.enabled, false);
  h.clock.advance(1 * M);
  assert.equal(h.engine.getRuleState('ops')?.enabled, true);
  assert.equal(h.engine.getRuleState('ops')?.disabledUntil, null);
  assert.ok(h.audit.some((e) => e.ruleId === 'ops' && e.kind === 'enabled' && e.detail['reason'] === 'expired'));

  h.broker.send(...youtube('online'));
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1, 'back in service');
});

test('a rule action toggles another rule: B is off for 30 minutes and does not run in the same event', async () => {
  const h = harness();
  h.engine.setRules([
    rule({
      id: 'a-disables-b',
      trigger: { events: ['pisound'] },
      when: { field: 'pisound.level', op: 'gt', value: 5 },
      then: [{ type: 'rule', ruleId: 'b-notifies', enabled: false, for: '30m' }],
    }),
    rule({ id: 'b-notifies' }),
  ]);
  h.broker.send('pisound', { level: 9 });
  await h.engine.idle();
  assert.equal(h.engine.getRuleState('b-notifies')?.enabled, false);
  assert.ok(h.broker.ruleEvents().some((e) => e.ruleId === 'b-notifies' && e.state === 'disabled' && e.actor === 'rule:a-disables-b'));

  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0, 'b is off, so it does not evaluate');

  h.clock.advance(30 * M);
  assert.equal(h.engine.getRuleState('b-notifies')?.enabled, true);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
});

test('a rule may not toggle itself, even when the rule is built by hand', async () => {
  const h = harness();
  const self = rule({ id: 'self' });
  h.engine.setRules([
    { ...self, then: [{ type: 'rule', ruleId: 'self', enabled: false }] },
  ]);
  h.broker.send(...youtube('offline'));
  await h.engine.idle();
  assert.equal(h.engine.getRuleState('self')?.enabled, true);
  assert.ok(h.audit.some((e) => e.kind === 'action' && e.detail['status'] === 'failed'));
});

// ---------------------------------------------------------------- sound boundary and pisound

test('pisound-triggered rule evaluates, but a rule file with a sound action never loads', async () => {
  const ok = validateRule({
    id: 'level-watch',
    mode: 'live',
    trigger: { events: ['pisound'] },
    when: { field: 'pisound.level', op: 'gt', value: 5 },
    then: [{ type: 'notify', contact: 'juha', subject: 'loud', body: 'x' }],
  });
  assert.equal(ok.ok, true, 'reading pisound as a trigger is allowed');

  const rejected = validateRule({
    id: 'mute-sound',
    trigger: { events: ['pisound'] },
    when: { field: 'pisound.level', op: 'gt', value: 5 },
    then: [{ type: 'action', id: 'pisound.mute' }],
  });
  assert.equal(rejected.ok, false);
  const rejectedHttp = validateRule({
    id: 'dsp-call',
    trigger: { events: ['pisound'] },
    when: { field: 'pisound.level', op: 'gt', value: 5 },
    then: [{ type: 'http', target: 'pisound-api', method: 'POST', path: '/dsp/mute' }],
  });
  assert.equal(rejectedHttp.ok, false);

  const h = harness();
  if (!ok.ok) throw new Error('unreachable');
  h.engine.setRules([ok.rule]);
  h.broker.send('pisound', { level: 7 });
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 1);
});

// ---------------------------------------------------------------- bookkeeping

test('setRules rejects duplicate ids; upsertRule replaces; removeRule forgets the rule', () => {
  const h = harness();
  assert.throws(() => h.engine.setRules([rule({ id: 'dup' }), rule({ id: 'dup' })]), /duplicate rule id/);

  h.engine.setRules([rule({ id: 'stream' })]);
  h.engine.upsertRule(rule({ id: 'stream', enabled: false }));
  assert.equal(h.engine.getRuleState('stream')?.enabled, false);
  assert.equal(h.engine.removeRule('stream'), true);
  assert.equal(h.engine.getRuleState('stream'), undefined);
  assert.equal(h.engine.removeRule('stream'), false);
});

test('a pending for-timer is cancelled when its rule is disabled', async () => {
  const h = harness();
  h.engine.setRules([
    rule({ id: 'slow', when: { field: 'youtube.state', op: 'eq', value: 'offline', for: '20s' } }),
  ]);
  h.broker.send(...youtube('offline'));
  assert.equal(h.clock.pendingCount(), 1, 'the recheck for the for-timer');
  h.engine.setEnabled('slow', false);
  assert.equal(h.clock.pendingCount(), 0);
  h.clock.advance(60 * S);
  await h.engine.idle();
  assert.equal(h.notify.calls.length, 0);
});

test('setEnabled rejects an unknown rule and a bad duration', () => {
  const h = harness();
  h.engine.setRules([rule({ id: 'known' })]);
  assert.throws(() => h.engine.setEnabled('nope', false), /unknown rule/);
  assert.throws(() => h.engine.setEnabled('known', false, { for: 'soon' }), /invalid duration/);
  assert.throws(() => h.engine.setEnabled('known', false, { until: new Date(SUNDAY_0700_HEL - 1000).toISOString() }), /future/);
});
