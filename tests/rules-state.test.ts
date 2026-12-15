import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleStateMachine, type RuleInputValue } from '../src/rules/rule-state.js';
import type { Rule } from '../src/rules/types.js';

const S = 1_000;
const M = 60 * S;
const H = 60 * M;

function makeRule(overrides: Partial<Rule> & { forDuration?: string } = {}): Rule {
  const { forDuration, ...rest } = overrides;
  const base: Rule = {
    id: 'stream-down',
    name: 'Stream down',
    enabled: true,
    mode: 'live',
    armed: false,
    tags: [],
    trigger: { events: ['youtube'] },
    when: {
      field: 'youtube.state',
      op: 'eq',
      value: 'offline',
      ...(forDuration === undefined ? {} : { for: forDuration }),
    } as Rule['when'],
    cooldown: '0s',
    debounce: '0s',
    rearm: 'on-false',
    then: [],
    else: [],
  };
  return { ...base, ...rest };
}

/** Feeds a sequence of [now, value] pairs and returns every result in order. */
function run(machine: RuleStateMachine, steps: Array<[number, RuleInputValue]>) {
  return steps.map(([now, value]) => machine.step({ now, value }));
}

// Helsinki wall-clock helper: winter (EET, UTC+2) and summer (EEST, UTC+3) offsets.
const helsinkiWinter = (y: number, m: number, d: number, hh: number, mm: number) => Date.UTC(y, m - 1, d, hh - 2, mm);
const helsinkiSummer = (y: number, m: number, d: number, hh: number, mm: number) => Date.UTC(y, m - 1, d, hh - 3, mm);

// ---------------------------------------------------------------- sanity of the calendar used below
test('fixtures: the dates used below fall on the weekdays and DST boundaries the tests assume', () => {
  const dow = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  assert.equal(dow(2026, 12, 20), 0); // Sunday
  assert.equal(dow(2026, 12, 21), 1); // Monday
  assert.equal(dow(2026, 12, 27), 0); // Sunday
  assert.equal(dow(2026, 3, 29), 0); // Sunday, DST starts
  assert.equal(dow(2026, 10, 25), 0); // Sunday, DST ends
  assert.equal(dow(2026, 7, 5), 0); // Sunday, summer time
  // 2026-03-29 03:00 EET becomes 04:00 EEST at 01:00 UTC.
  assert.equal(Date.UTC(2026, 2, 29, 1, 0), helsinkiSummer(2026, 3, 29, 4, 0));
});

// ---------------------------------------------------------------- for-timer
test('for: fires only after the condition has held for the full duration', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '20s' }));
  const [a, b, c] = run(m, [
    [0, true],
    [10 * S, true],
    [20 * S, true],
  ]);
  assert.equal(a?.fire, false);
  assert.equal(a?.nextCheckAt, 20 * S);
  assert.equal(b?.fire, false);
  assert.equal(b?.nextCheckAt, 20 * S);
  assert.equal(c?.fire, true);
});

test('for: a false input resets the pending timer', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '20s' }));
  const out = run(m, [
    [0, true],
    [15 * S, false],
    [16 * S, true],
    [30 * S, true], // only 14 s since the new start: not yet
    [36 * S, true], // 20 s since 16 s: fires
  ]);
  assert.equal(out[1]?.fire, false);
  assert.equal(out[2]?.nextCheckAt, 36 * S);
  assert.equal(out[3]?.fire, false);
  assert.equal(out[4]?.fire, true);
});

test('for: unknown counts as false and resets the pending timer', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '20s' }));
  const out = run(m, [
    [0, true],
    [5 * S, 'unknown'],
    [6 * S, true],
    [20 * S, true], // 14 s after restart: no fire at the old 20 s mark
    [26 * S, true],
  ]);
  assert.equal(out[1]?.fire, false);
  assert.equal(out[1]?.nextCheckAt, null);
  assert.equal(out[3]?.fire, false);
  assert.equal(out[4]?.fire, true);
});

test('for: an unknown on its own never fires', () => {
  const m = new RuleStateMachine(makeRule());
  const out = run(m, [
    [0, 'unknown'],
    [S, 'unknown'],
  ]);
  assert.ok(out.every((r) => r.fire === false && r.recover === false));
});

// ---------------------------------------------------------------- once per episode
test('on-false: fires exactly once per true-episode', () => {
  const m = new RuleStateMachine(makeRule());
  const out = run(m, [
    [0, true],
    [S, true],
    [2 * S, true],
    [3 * S, false],
    [4 * S, true],
    [5 * S, true],
  ]);
  assert.deepEqual(
    out.map((r) => r.fire),
    [true, false, false, false, true, false],
  );
  assert.equal(m.getState().firedThisEpisode, true);
});

test('on-false: stays quiet while held after firing, with no timer requested', () => {
  const m = new RuleStateMachine(makeRule());
  run(m, [[0, true]]);
  const later = m.step({ now: 10 * H, value: true });
  assert.equal(later.fire, false);
  assert.equal(later.nextCheckAt, null);
});

// ---------------------------------------------------------------- rearm every-cooldown
test('every-cooldown: fires again each time the cooldown has elapsed while still true', () => {
  const m = new RuleStateMachine(makeRule({ rearm: 'every-cooldown', cooldown: '10s' }));
  const fires: number[] = [];
  for (let t = 0; t <= 35 * S; t += S) {
    const r = m.step({ now: t, value: true });
    if (r.fire) fires.push(t);
  }
  assert.deepEqual(fires, [0, 10 * S, 20 * S, 30 * S]);
});

test('every-cooldown: nextCheckAt after a fire is the end of the cooldown', () => {
  const m = new RuleStateMachine(makeRule({ rearm: 'every-cooldown', cooldown: '10s' }));
  const r = m.step({ now: 0, value: true });
  assert.equal(r.fire, true);
  assert.equal(r.nextCheckAt, 10 * S);
});

test('every-cooldown with zero cooldown does not ask for a timer', () => {
  const m = new RuleStateMachine(makeRule({ rearm: 'every-cooldown' }));
  const r = m.step({ now: 0, value: true });
  assert.equal(r.fire, true);
  assert.equal(r.nextCheckAt, null);
});

// ---------------------------------------------------------------- recover
test('recover: fires on true-to-false only after the episode fired', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '5s' }));
  const out = run(m, [
    [0, true],
    [5 * S, true], // fires
    [6 * S, false], // recover
    [7 * S, false], // no repeat
  ]);
  assert.equal(out[1]?.fire, true);
  assert.equal(out[2]?.recover, true);
  assert.equal(out[3]?.recover, false);
});

test('recover: not signalled for an episode that never fired (false during for-timer)', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '20s' }));
  const out = run(m, [
    [0, true],
    [5 * S, false],
    [6 * S, false],
  ]);
  assert.ok(out.every((r) => r.recover === false));
});

test('recover: unknown ends an episode like false does', () => {
  const m = new RuleStateMachine(makeRule());
  const out = run(m, [
    [0, true],
    [S, 'unknown'],
  ]);
  assert.equal(out[1]?.recover, true);
});

test('recover: a new episode after recovery fires again and can recover again', () => {
  const m = new RuleStateMachine(makeRule());
  const out = run(m, [
    [0, true],
    [S, false],
    [2 * S, true],
    [3 * S, false],
  ]);
  assert.equal(out[0]?.fire, true);
  assert.equal(out[1]?.recover, true);
  assert.equal(out[2]?.fire, true);
  assert.equal(out[3]?.recover, true);
});

// ---------------------------------------------------------------- window
test('window: fires inside Sunday 08:30-13:00 Helsinki (winter, EET)', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const inside = new RuleStateMachine(rule).step({ now: helsinkiWinter(2026, 12, 20, 8, 30), value: true });
  assert.equal(inside.fire, true);
  const late = new RuleStateMachine(rule).step({ now: helsinkiWinter(2026, 12, 20, 12, 59), value: true });
  assert.equal(late.fire, true);
});

test('window: outside the bounds is suppressed with reason "window"', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const early = new RuleStateMachine(rule).step({ now: helsinkiWinter(2026, 12, 20, 8, 29), value: true });
  assert.equal(early.fire, false);
  assert.equal(early.reason, 'window');
  const end = new RuleStateMachine(rule).step({ now: helsinkiWinter(2026, 12, 20, 13, 0), value: true });
  assert.equal(end.fire, false);
  assert.equal(end.reason, 'window');
});

test('window: day filter rejects a Monday at a Sunday time', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const monday = new RuleStateMachine(rule).step({ now: helsinkiWinter(2026, 12, 21, 9, 0), value: true });
  assert.equal(monday.fire, false);
  assert.equal(monday.reason, 'window');
});

test('window: suppressed fire points nextCheckAt at the next window opening', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const m = new RuleStateMachine(rule);
  // Monday 09:00 local: next opening is Sunday 08:30 local.
  const r = m.step({ now: helsinkiWinter(2026, 12, 21, 9, 0), value: true });
  assert.equal(r.nextCheckAt, helsinkiWinter(2026, 12, 27, 8, 30));
  // Stepping at that instant still held fires.
  assert.equal(m.step({ now: helsinkiWinter(2026, 12, 27, 8, 30), value: true }).fire, true);
});

test('window: DST start day (Sunday 2026-03-29) uses EEST for 08:30 and 13:00', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  // 08:30 EEST is 05:30 UTC (not 06:30 UTC as in winter).
  assert.equal(new RuleStateMachine(rule).step({ now: Date.UTC(2026, 2, 29, 5, 30), value: true }).fire, true);
  const before = new RuleStateMachine(rule).step({ now: Date.UTC(2026, 2, 29, 5, 29), value: true });
  assert.equal(before.fire, false);
  assert.equal(before.reason, 'window');
  // 13:00 EEST is 10:00 UTC.
  assert.equal(new RuleStateMachine(rule).step({ now: Date.UTC(2026, 2, 29, 9, 59), value: true }).fire, true);
  assert.equal(new RuleStateMachine(rule).step({ now: Date.UTC(2026, 2, 29, 10, 0), value: true }).fire, false);
});

test('window: nextCheckAt across the DST change is the EEST 08:30, not an hour off', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const m = new RuleStateMachine(rule);
  // Saturday 2026-03-28 20:00 local (EET, 18:00 UTC).
  const r = m.step({ now: Date.UTC(2026, 2, 28, 18, 0), value: true });
  assert.equal(r.reason, 'window');
  assert.equal(r.nextCheckAt, Date.UTC(2026, 2, 29, 5, 30));
});

test('window: nextCheckAt across the DST end (Sunday 2026-10-25) is the EET 08:30', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  const m = new RuleStateMachine(rule);
  // Saturday 2026-10-24 20:00 local (EEST, 17:00 UTC).
  const r = m.step({ now: Date.UTC(2026, 9, 24, 17, 0), value: true });
  assert.equal(r.nextCheckAt, helsinkiWinter(2026, 10, 25, 8, 30));
});

test('window: summer time (EEST) in an arbitrary week uses the local clock', () => {
  const rule = makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Europe/Helsinki' } });
  assert.equal(new RuleStateMachine(rule).step({ now: helsinkiSummer(2026, 7, 5, 8, 30), value: true }).fire, true);
  assert.equal(new RuleStateMachine(rule).step({ now: helsinkiSummer(2026, 7, 5, 8, 29), value: true }).fire, false);
});

// ---------------------------------------------------------------- cooldown
test('cooldown: a new episode within the cooldown is suppressed, then fires when it ends', () => {
  const m = new RuleStateMachine(makeRule({ cooldown: '10m' }));
  assert.equal(m.step({ now: 0, value: true }).fire, true);
  m.step({ now: M, value: false });
  const blocked = m.step({ now: 2 * M, value: true });
  assert.equal(blocked.fire, false);
  assert.equal(blocked.reason, 'cooldown');
  assert.equal(blocked.nextCheckAt, 10 * M);
  assert.equal(m.step({ now: 10 * M, value: true }).fire, true);
});

test('cooldown: getState reports the remaining cooldown', () => {
  const m = new RuleStateMachine(makeRule({ cooldown: '10m' }));
  m.step({ now: 0, value: true });
  assert.equal(m.getState(3 * M).cooldownRemainingMs, 7 * M);
  assert.equal(m.getState(11 * M).cooldownRemainingMs, 0);
  assert.equal(m.getState(3 * M).lastFiredAt, 0);
});

// ---------------------------------------------------------------- debounce
test('debounce: a change within debounce ms of the previous accepted change is ignored', () => {
  const m = new RuleStateMachine(makeRule({ debounce: '2s' }));
  assert.equal(m.step({ now: 0, value: true }).fire, true);
  // 0.5 s later a false flap is ignored: still held, no recover.
  const flap = m.step({ now: 500, value: false });
  assert.equal(flap.recover, false);
  assert.equal(m.getState(500).condition, true);
});

test('debounce: changes spaced wider than the debounce are accepted', () => {
  const m = new RuleStateMachine(makeRule({ debounce: '2s' }));
  m.step({ now: 0, value: true }); // fires
  const off = m.step({ now: 10 * S, value: false }); // accepted, recover
  assert.equal(off.recover, true);
  const ignoredOn = m.step({ now: 11 * S, value: true }); // 1 s after the change at 10 s: ignored
  assert.equal(ignoredOn.fire, false);
  assert.equal(m.getState(11 * S).condition, false);
  const on = m.step({ now: 13 * S, value: true }); // 3 s after: accepted and fires
  assert.equal(on.fire, true);
});

// ---------------------------------------------------------------- rate cap
test('rate cap: the 7th firing inside a minute is suppressed with reason rate-cap and trips', () => {
  const m = new RuleStateMachine(makeRule());
  const out: Array<{ fire: boolean; reason?: string }> = [];
  for (let i = 0; i < 7; i++) {
    out.push(m.step({ now: i * 2 * S, value: true }));
    m.step({ now: i * 2 * S + S, value: false });
  }
  assert.equal(out.slice(0, 6).every((r) => r.fire), true);
  assert.equal(out[6]?.fire, false);
  assert.equal(out[6]?.reason, 'rate-cap');
  assert.equal(m.getState(12 * S).tripped, true);
});

test('rate cap: default is 6 per minute and tripped stays false before the cap', () => {
  const m = new RuleStateMachine(makeRule());
  for (let i = 0; i < 6; i++) {
    assert.equal(m.step({ now: i * 2 * S, value: true }).fire, true);
    m.step({ now: i * 2 * S + S, value: false });
  }
  assert.equal(m.getState().tripped, false);
});

test('rate cap: the option lowers the limit', () => {
  const m = new RuleStateMachine(makeRule(), { rateCapPerMinute: 2 });
  assert.equal(m.step({ now: 0, value: true }).fire, true);
  m.step({ now: S, value: false });
  assert.equal(m.step({ now: 2 * S, value: true }).fire, true);
  m.step({ now: 3 * S, value: false });
  const third = m.step({ now: 4 * S, value: true });
  assert.equal(third.fire, false);
  assert.equal(third.reason, 'rate-cap');
  assert.equal(m.getState().tripped, true);
});

test('rate cap: the window slides, so firings a minute apart are allowed again', () => {
  const m = new RuleStateMachine(makeRule(), { rateCapPerMinute: 1 });
  assert.equal(m.step({ now: 0, value: true }).fire, true);
  m.step({ now: S, value: false });
  assert.equal(m.step({ now: 2 * S, value: true }).reason, 'rate-cap');
  m.step({ now: 3 * S, value: false });
  assert.equal(m.step({ now: 61 * S, value: true }).fire, true);
});

// ---------------------------------------------------------------- enable / disable
test('disabled rule never fires and reports reason disabled', () => {
  const m = new RuleStateMachine(makeRule({ enabled: false }));
  const r = m.step({ now: 0, value: true });
  assert.equal(r.fire, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(r.nextCheckAt, null);
  assert.equal(m.getState(0).condition, false);
});

test('setEnabled(false) resets a pending for-timer, so re-enabling starts the timer again', () => {
  const m = new RuleStateMachine(makeRule({ forDuration: '20s' }));
  m.step({ now: 0, value: true });
  m.setEnabled(false, 5 * S);
  assert.equal(m.getState(5 * S).pendingSince, null);
  m.setEnabled(true, 6 * S);
  const pending = m.step({ now: 6 * S, value: true });
  assert.equal(pending.fire, false);
  assert.equal(pending.nextCheckAt, 26 * S);
  assert.equal(m.step({ now: 20 * S, value: true }).fire, false);
  assert.equal(m.step({ now: 26 * S, value: true }).fire, true);
});

test('setEnabled(false) mid-episode: no recover on the next false, and a new episode fires again', () => {
  const m = new RuleStateMachine(makeRule());
  assert.equal(m.step({ now: 0, value: true }).fire, true);
  m.setEnabled(false, S);
  assert.equal(m.step({ now: 2 * S, value: false }).recover, false);
  m.setEnabled(true, 3 * S);
  assert.equal(m.step({ now: 4 * S, value: true }).fire, true);
});

test('setEnabled(true) clears tripped', () => {
  const m = new RuleStateMachine(makeRule(), { rateCapPerMinute: 1 });
  m.step({ now: 0, value: true });
  m.step({ now: S, value: false });
  m.step({ now: 2 * S, value: true });
  assert.equal(m.getState(2 * S).tripped, true);
  m.setEnabled(false, 3 * S);
  m.setEnabled(true, 4 * S);
  assert.equal(m.getState(4 * S).tripped, false);
});

// ---------------------------------------------------------------- input validation
test('constructor rejects an invalid duration or timezone', () => {
  assert.throws(() => new RuleStateMachine(makeRule({ forDuration: 'soon' })), /when\.for/);
  assert.throws(
    () => new RuleStateMachine(makeRule({ window: { days: ['sun'], from: '08:30', to: '13:00', tz: 'Mars/Olympus' } })),
    /invalid timezone/,
  );
});
