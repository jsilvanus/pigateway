import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRule, RULE_LIMITS } from '../src/rules/schema.js';
import { parseDuration, KNOWN_EVENT_TYPES } from '../src/rules/types.js';

const streamDown = () => ({
  id: 'stream-down',
  name: 'Stream down during service',
  enabled: true,
  mode: 'live',
  trigger: { events: ['youtube'] },
  when: {
    all: [
      { field: 'youtube.state', op: 'eq', value: 'offline' },
      { not: { field: 'world.rundown.phase', op: 'eq', value: 'idle' } },
    ],
    for: '20s',
  },
  window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' },
  cooldown: '10m',
  debounce: '2s',
  rearm: 'on-false',
  then: [
    { type: 'notify', contact: 'juha', subject: 'Stream is down', body: 'YouTube went offline {{time}}' },
  ],
  else: [],
});

/** A minimal valid rule; tests override or delete fields from this. */
const minimal = () => ({
  id: 'min',
  trigger: { events: ['pisound'] },
  when: { field: 'pisound.x', op: 'exists' },
  then: [{ type: 'emit' }],
});

function assertRejected(input: unknown, pattern: RegExp): string[] {
  const result = validateRule(input);
  assert.equal(result.ok, false, 'expected the rule to be rejected');
  if (result.ok) throw new Error('unreachable');
  assert.ok(
    result.errors.some((e) => pattern.test(e)),
    `no error matching ${pattern}; got: ${JSON.stringify(result.errors)}`,
  );
  return result.errors;
}

function withThen(actions: unknown[]) {
  return { ...minimal(), then: actions };
}

/** Builds a chain of `not` nodes around one leaf: nest(0) is the bare leaf. */
function nest(levels: number): unknown {
  let node: unknown = { field: 'pisound.x', op: 'exists' };
  for (let i = 0; i < levels; i++) node = { not: node };
  return node;
}

test('parseDuration accepts s, m, h and rejects anything else', () => {
  assert.equal(parseDuration('20s'), 20_000);
  assert.equal(parseDuration('10m'), 600_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('0s'), 0);
  for (const bad of ['', '20', '20 s', '1.5m', '-5s', '10x', '1d', 'abc', '1234567s']) {
    assert.equal(parseDuration(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('the plan stream-down example validates and keeps its values', () => {
  const result = validateRule(streamDown());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const rule = result.rule;
  assert.equal(rule.id, 'stream-down');
  assert.equal(rule.name, 'Stream down during service');
  assert.equal(rule.mode, 'live');
  assert.deepEqual(rule.trigger, { events: ['youtube'] });
  assert.equal(rule.when.for, '20s');
  assert.deepEqual(rule.window, { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' });
  assert.equal(rule.cooldown, '10m');
  assert.equal(rule.debounce, '2s');
  assert.equal(rule.rearm, 'on-false');
  assert.deepEqual(rule.then, [
    { type: 'notify', contact: 'juha', subject: 'Stream is down', body: 'YouTube went offline {{time}}' },
  ]);
  assert.deepEqual(rule.else, []);
});

test('defaults: enabled true, mode dry, armed false, cooldown and debounce 0s, rearm on-false', () => {
  const result = validateRule(minimal());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const rule = result.rule;
  assert.equal(rule.enabled, true);
  assert.equal(rule.mode, 'dry');
  assert.equal(rule.armed, false);
  assert.equal(rule.cooldown, '0s');
  assert.equal(rule.debounce, '0s');
  assert.equal(rule.rearm, 'on-false');
  assert.deepEqual(rule.tags, []);
  assert.deepEqual(rule.else, []);
  assert.equal(rule.name, 'min', 'name defaults to id');
  assert.equal('window' in rule, false, 'window is absent when not given');
  assert.equal('staleAfter' in rule, false, 'staleAfter is absent when not given');
});

test('window defaults its timezone to Europe/Helsinki', () => {
  const input = { ...minimal(), window: { days: ['mon', 'fri'], from: '09:00', to: '17:30' } };
  const result = validateRule(input);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.rule.window, { days: ['mon', 'fri'], from: '09:00', to: '17:30', tz: 'Europe/Helsinki' });
});

test('rule-level staleAfter and tags are kept when valid', () => {
  const input = { ...minimal(), staleAfter: '60s', tags: ['service', 'maintenance-1'] };
  const result = validateRule(input);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.rule.staleAfter, '60s');
  assert.deepEqual(result.rule.tags, ['service', 'maintenance-1']);
});

test('non-object input is rejected', () => {
  for (const bad of [null, 'rule', 42, [], undefined]) {
    assertRejected(bad, /^rule: must be an object$/);
  }
});

test('unknown top-level keys are rejected, so typos like "actions" do not pass silently', () => {
  assertRejected({ ...minimal(), actions: [] }, /unknown key "actions"/);
});

test('id must be lowercase a-z, 0-9 or hyphen, 1 to 64 characters', () => {
  assertRejected({ ...minimal(), id: 'Stream-Down' }, /^id: must be 1-64/);
  assertRejected({ ...minimal(), id: 'stream_down' }, /^id: must be 1-64/);
  assertRejected({ ...minimal(), id: 'has space' }, /^id: must be 1-64/);
  assertRejected({ ...minimal(), id: '' }, /^id: must be 1-64/);
  assertRejected({ ...minimal(), id: 'a'.repeat(65) }, /^id: must be 1-64/);
  assertRejected({ ...minimal(), id: 42 }, /^id: must be 1-64/);
  const ok = validateRule({ ...minimal(), id: 'a'.repeat(64) });
  assert.equal(ok.ok, true, '64 characters is allowed');
});

test('trigger events must be known GatewayEvent types, and "rule" is known for later', () => {
  assertRejected({ ...minimal(), trigger: { events: ['not-a-bus-event'] } }, /unknown event type "not-a-bus-event"/);
  assertRejected({ ...minimal(), trigger: { events: [] } }, /trigger\.events: must be a non-empty list/);
  assertRejected({ ...minimal(), trigger: { events: ['youtube', 'youtube'] } }, /duplicate event type/);
  assert.ok((KNOWN_EVENT_TYPES as readonly string[]).includes('rule'));
  assert.ok((KNOWN_EVENT_TYPES as readonly string[]).includes('pisound'));
  assert.ok((KNOWN_EVENT_TYPES as readonly string[]).includes('sound.tag'));
  const ok = validateRule({ ...minimal(), trigger: { events: ['rule', 'world-state'] } });
  assert.equal(ok.ok, true);
});

test('durations must be valid strings', () => {
  assertRejected({ ...minimal(), cooldown: '10 minutes' }, /^cooldown: must be a duration/);
  assertRejected({ ...minimal(), debounce: 2000 }, /^debounce: must be a duration/);
  assertRejected({ ...minimal(), staleAfter: '1d' }, /^staleAfter: must be a duration/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'exists', for: '20' } }, /^when\.for: must be a duration/);
});

test('windows: days, HH:MM times, ordering and timezone are checked', () => {
  const base = { days: ['sun'], from: '08:30', to: '13:00' };
  assertRejected({ ...minimal(), window: { ...base, days: [] } }, /window\.days: must be a non-empty list/);
  assertRejected({ ...minimal(), window: { ...base, days: ['funday'] } }, /window\.days: must be a non-empty list/);
  assertRejected({ ...minimal(), window: { ...base, days: ['sun', 'sun'] } }, /window\.days: must be a non-empty list/);
  assertRejected({ ...minimal(), window: { ...base, from: '25:00' } }, /window\.from: must be a 24h time/);
  assertRejected({ ...minimal(), window: { ...base, to: '8:30' } }, /window\.to: must be a 24h time/);
  assertRejected({ ...minimal(), window: { ...base, from: '13:00', to: '08:30' } }, /"from" must be earlier than "to"/);
  assertRejected({ ...minimal(), window: { ...base, tz: 'Mars/Olympus' } }, /window\.tz: must be a valid IANA timezone/);
  assertRejected({ ...minimal(), window: { ...base, extra: true } }, /window: unknown key "extra"/);
});

test('condition ops: unknown op, missing value, wrong value types and exists with a value are rejected', () => {
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'like', value: 'x' } }, /when\.op: must be one of/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'eq' } }, /when\.value: required for op "eq"/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'exists', value: 1 } }, /"exists" takes no value/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'in', value: 'offline' } }, /"in" needs a non-empty array/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'in', value: [] } }, /"in" needs a non-empty array/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'gt', value: true } }, /"gt" needs a number or a string/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'eq', value: { x: 1 } } }, /"eq" needs a string, number, boolean or null/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'matches', value: 5 } }, /"matches" needs a regex string/);
  assertRejected({ ...minimal(), when: { field: 'a.b', op: 'eq', value: 1, extra: 1 } }, /when: unknown key "extra"/);
});

test('in accepts a list of scalars and contains accepts a scalar', () => {
  const inOp = validateRule({ ...minimal(), when: { field: 'a.b', op: 'in', value: ['offline', 'error'] } });
  assert.equal(inOp.ok, true);
  const contains = validateRule({ ...minimal(), when: { field: 'a.b', op: 'contains', value: 'Juha' } });
  assert.equal(contains.ok, true);
});

test('field paths must be dotted identifiers', () => {
  assertRejected({ ...minimal(), when: { field: 'youtube..state', op: 'exists' } }, /when\.field: must be a dotted field path/);
  assertRejected({ ...minimal(), when: { field: 'a b', op: 'exists' } }, /when\.field: must be a dotted field path/);
  assertRejected({ ...minimal(), when: { field: '', op: 'exists' } }, /when\.field: must be a dotted field path/);
  const ok = validateRule({ ...minimal(), when: { field: 'last.pisound.x', op: 'exists' } });
  assert.equal(ok.ok, true);
});

test('matches: regex is limited to 200 characters and must compile', () => {
  assertRejected(
    { ...minimal(), when: { field: 'a.b', op: 'matches', value: '(' } },
    /invalid regex/,
  );
  assertRejected(
    { ...minimal(), when: { field: 'a.b', op: 'matches', value: 'a'.repeat(201) } },
    /regex is longer than 200 characters/,
  );
  const atLimit = validateRule({ ...minimal(), when: { field: 'a.b', op: 'matches', value: 'a'.repeat(200) } });
  assert.equal(atLimit.ok, true, 'exactly 200 characters is allowed');
});

test('condition tree: empty all/any, ambiguous nodes and `for` inside the tree are rejected', () => {
  assertRejected({ ...minimal(), when: { all: [] } }, /when\.all: must be a non-empty array/);
  assertRejected({ ...minimal(), when: { any: [] } }, /when\.any: must be a non-empty array/);
  assertRejected(
    { ...minimal(), when: { all: [{ field: 'a.b', op: 'exists' }], any: [{ field: 'a.b', op: 'exists' }] } },
    /when: unknown key "any"/,
  );
  assertRejected(
    { ...minimal(), when: { all: [{ field: 'a.b', op: 'exists', for: '5s' }] } },
    /when\.all\[0\]: unknown key "for"/,
  );
  assertRejected({ ...minimal(), when: 'youtube.state == offline' }, /^when: must be an object$/);
});

test('condition depth: 7 levels of not around a leaf is allowed, 8 is rejected', () => {
  // The root of `when` is level 1, so a leaf under 7 `not` nodes sits at level 8.
  const ok = validateRule({ ...minimal(), when: nest(7) });
  assert.equal(ok.ok, true, 'depth 8 must be accepted');
  assertRejected({ ...minimal(), when: nest(8) }, /nested deeper than 8 levels/);
});

test('condition leaves: 50 leaves are allowed, 51 are rejected', () => {
  const leaves = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ field: `pisound.v${i}`, op: 'eq', value: i }));
  assert.equal(validateRule({ ...minimal(), when: { all: leaves(RULE_LIMITS.maxLeaves) } }).ok, true);
  assertRejected({ ...minimal(), when: { all: leaves(RULE_LIMITS.maxLeaves + 1) } }, /more than 50 leaves/);
});

test('then is required and must not be empty; else may be empty', () => {
  assertRejected({ ...minimal(), then: undefined }, /^then: at least one action is required$/);
  assertRejected({ ...minimal(), then: [] }, /^then: at least one action is required$/);
  assert.equal(validateRule({ ...minimal(), else: [] }).ok, true);
});

test('unknown action types are rejected, including sound-flavoured ones', () => {
  for (const type of ['tts', 'audio', 'sound', 'shell', 'exec', 'webhook']) {
    assertRejected(withThen([{ type }]), /then\[0\]\.type: unknown action type/);
  }
  assertRejected(
    { ...minimal(), else: [{ type: 'play-sound', file: 'x.wav' }] },
    /else\[0\]\.type: unknown action type "play-sound"/,
  );
});

test('notify requires contact, subject and body', () => {
  assertRejected(withThen([{ type: 'notify', contact: 'juha', subject: 'Hi' }]), /then\[0\]\.body: must be a string/);
  assertRejected(withThen([{ type: 'notify', contact: 'Juha Ylinen', subject: 'Hi', body: 'x' }]), /then\[0\]\.contact: must be 1-64/);
});

test('emit accepts optional data object only', () => {
  assert.equal(validateRule(withThen([{ type: 'emit', data: { level: 2 } }])).ok, true);
  assertRejected(withThen([{ type: 'emit', data: 'oops' }]), /then\[0\]\.data: must be an object/);
});

test('rule action toggles another rule; a rule may not toggle itself', () => {
  assert.equal(validateRule(withThen([{ type: 'rule', ruleId: 'other-rule', enabled: false, for: '30m' }])).ok, true);
  assertRejected(withThen([{ type: 'rule', ruleId: 'min', enabled: false }]), /may not enable or disable itself/);
  assertRejected(withThen([{ type: 'rule', ruleId: 'other-rule' }]), /then\[0\]\.enabled: must be true or false/);
});

test('action: ids that start with sound, pisound, dsp, agc, soundweb or mixer are rejected', () => {
  const forbidden = [
    'pisound.set-volume',
    'pisound',
    'sound.mute',
    'soundweb.mute',
    'dsp.set-gain',
    'agc.enable',
    'mixer.fader-1',
    'PiSound.Set',
    'Sound.Mute',
  ];
  for (const id of forbidden) {
    assertRejected(withThen([{ type: 'action', id, params: {} }]), /is a sound\/DSP action; rules may never run it/);
  }
});

test('action: ordinary registry ids are allowed, including in else', () => {
  assert.equal(validateRule(withThen([{ type: 'action', id: 'rundown.next', params: {} }])).ok, true);
  const ok = validateRule({ ...minimal(), else: [{ type: 'action', id: 'encoder.start' }] });
  assert.equal(ok.ok, true);
  assertRejected(
    { ...minimal(), else: [{ type: 'action', id: 'pisound.set-volume' }] },
    /else\[0\]: action id "pisound.set-volume" is a sound\/DSP action/,
  );
});

test('http: targets and paths touching sound or DSP are rejected, by target name or by path', () => {
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ target: 'pisound', method: 'POST', path: '/api/v1/notify' }, /http target "pisound" is a sound\/DSP target/],
    [{ target: 'soundweb-bridge', method: 'GET', path: '/status' }, /http target "soundweb-bridge" is a sound\/DSP target/],
    [{ target: 'pidsp', method: 'POST', path: '/dsp/gain' }, /http path "\/dsp\/gain" is a sound\/DSP path/],
    [{ target: 'pigw', method: 'POST', path: '/api/agc/enable' }, /http path "\/api\/agc\/enable" is a sound\/DSP path/],
    [{ target: 'pigw', method: 'POST', path: '/api/pisound/volume' }, /is a sound\/DSP path/],
    [{ target: 'pigw', method: 'PUT', path: '/api/v1/sound/mute' }, /is a sound\/DSP path/],
  ];
  for (const [http, pattern] of bad) {
    assertRejected(withThen([{ type: 'http', ...http }]), pattern);
  }
});

test('http: an ordinary named target with a plain path is allowed', () => {
  const result = validateRule(withThen([{ type: 'http', target: 'pinotify', method: 'POST', path: '/api/send', body: { to: 'juha' } }]));
  assert.equal(result.ok, true);
});

test('http: free URLs, protocol-relative and traversal paths are rejected', () => {
  assertRejected(withThen([{ type: 'http', target: 'pinotify', method: 'GET', path: 'https://evil.example/x' }]), /path: must start with "\/"/);
  assertRejected(withThen([{ type: 'http', target: 'pinotify', method: 'GET', path: '//evil.example/x' }]), /path: must start with "\/"/);
  assertRejected(withThen([{ type: 'http', target: 'pinotify', method: 'GET', path: '/a/../../b' }]), /path: must start with "\/"/);
  assertRejected(withThen([{ type: 'http', target: 'pinotify', method: 'TRACE', path: '/x' }]), /method: must be one of/);
  assertRejected(withThen([{ type: 'http', target: 'http://evil.example', method: 'GET', path: '/x' }]), /target: must be 1-64/);
});

test('mode, armed, rearm and enabled are type- and enum-checked', () => {
  assertRejected({ ...minimal(), mode: 'test' }, /^mode: must be one of live, dry$/);
  assertRejected({ ...minimal(), armed: 'yes' }, /^armed: must be true or false$/);
  assertRejected({ ...minimal(), rearm: 'always' }, /^rearm: must be one of on-false, every-cooldown$/);
  assertRejected({ ...minimal(), enabled: 'true' }, /^enabled: must be true or false$/);
  assertRejected({ ...minimal(), tags: ['Service Time'] }, /^tags: each tag must be/);
});

test('every error is reported, not just the first', () => {
  const result = validateRule({
    id: 'BAD',
    trigger: { events: ['nope'] },
    when: { field: 'a.b', op: 'like' },
    then: [{ type: 'action', id: 'pisound.x' }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.errors.length >= 4, `expected several errors, got ${JSON.stringify(result.errors)}`);
});
