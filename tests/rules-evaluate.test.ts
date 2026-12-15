import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, type EvalContext, type LastEvent } from '../src/rules/evaluate.js';
import type { Condition } from '../src/rules/types.js';

const NOW = 1_000_000;

function lastMap(entries: Record<string, LastEvent> = {}): Map<string, LastEvent> {
  return new Map(Object.entries(entries));
}

function ctx(overrides: Partial<EvalContext> = {}): EvalContext {
  return { last: lastMap(), now: NOW, ...overrides };
}

const leaf = (field: string, op: string, value?: unknown) =>
  ({ field, op, ...(value === undefined ? {} : { value }) }) as Condition;

/** Evaluates a single leaf against a context and returns its tri-state value. */
function leafValue(field: string, op: string, value: unknown, c: EvalContext) {
  return evaluate(leaf(field, op, value), c).value;
}

const youtubeOffline = () =>
  ctx({
    event: { type: 'youtube', data: { state: 'offline' }, at: NOW },
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW } }),
  });

// ---------------------------------------------------------------- ops

test('eq and ne compare strictly', () => {
  const c = youtubeOffline();
  assert.equal(leafValue('youtube.state', 'eq', 'offline', c), true);
  assert.equal(leafValue('youtube.state', 'eq', 'live', c), false);
  assert.equal(leafValue('youtube.state', 'eq', 1, c), false);
  assert.equal(leafValue('youtube.state', 'ne', 'live', c), true);
  assert.equal(leafValue('youtube.state', 'ne', 'offline', c), false);
});

test('eq and ne distinguish null from missing and treat null as a present value', () => {
  const c = ctx({ last: lastMap({ atem: { data: { program: null }, at: NOW } }) });
  assert.equal(leafValue('atem.program', 'eq', null, c), true);
  assert.equal(leafValue('atem.program', 'exists', undefined, c), true);
  assert.equal(leafValue('atem.program', 'ne', null, c), false);
});

test('gt, gte, lt, lte on numbers', () => {
  const c = ctx({ last: lastMap({ pisound: { data: { level: 5 }, at: NOW } }) });
  assert.equal(leafValue('pisound.level', 'gt', 4, c), true);
  assert.equal(leafValue('pisound.level', 'gt', 5, c), false);
  assert.equal(leafValue('pisound.level', 'gte', 5, c), true);
  assert.equal(leafValue('pisound.level', 'lt', 6, c), true);
  assert.equal(leafValue('pisound.level', 'lt', 5, c), false);
  assert.equal(leafValue('pisound.level', 'lte', 5, c), true);
  assert.equal(leafValue('pisound.level', 'lte', 4, c), false);
});

test('gt, gte, lt, lte on strings compare lexicographically (ISO times sort correctly)', () => {
  const c = ctx({ last: lastMap({ rundown: { data: { start: '2026-12-13T10:00' }, at: NOW } }) });
  assert.equal(leafValue('rundown.start', 'gt', '2026-12-12T00:00', c), true);
  assert.equal(leafValue('rundown.start', 'lt', '2026-12-14T00:00', c), true);
  assert.equal(leafValue('rundown.start', 'gte', '2026-12-13T10:00', c), true);
  assert.equal(leafValue('rundown.start', 'lte', '2026-12-13T09:59', c), false);
});

test('gt, gte, lt, lte return false on type mismatch, never unknown', () => {
  const c = ctx({ last: lastMap({ pisound: { data: { level: 5, name: 'x' }, at: NOW } }) });
  assert.equal(leafValue('pisound.level', 'gt', '4', c), false);
  assert.equal(leafValue('pisound.name', 'lt', 3, c), false);
  assert.equal(leafValue('pisound.level', 'gte', null, c), false);
  assert.equal(leafValue('pisound.level', 'lte', [5], c), false);
});

test('in matches membership in an array', () => {
  const c = youtubeOffline();
  assert.equal(leafValue('youtube.state', 'in', ['offline', 'error'], c), true);
  assert.equal(leafValue('youtube.state', 'in', ['live', 'error'], c), false);
});

test('in with a non-array expected is false', () => {
  assert.equal(leafValue('youtube.state', 'in', 'offline', youtubeOffline()), false);
});

test('contains works on strings and arrays', () => {
  const c = ctx({
    last: lastMap({
      transcript: { data: { text: 'hello world', words: ['a', 'b'] }, at: NOW },
    }),
  });
  assert.equal(leafValue('transcript.text', 'contains', 'world', c), true);
  assert.equal(leafValue('transcript.text', 'contains', 'mars', c), false);
  assert.equal(leafValue('transcript.words', 'contains', 'b', c), true);
  assert.equal(leafValue('transcript.words', 'contains', 'z', c), false);
});

test('contains is false for other value types', () => {
  const c = ctx({ last: lastMap({ pisound: { data: { level: 5 }, at: NOW } }) });
  assert.equal(leafValue('pisound.level', 'contains', 5, c), false);
  assert.equal(leafValue('pisound.level', 'contains', '5', c), false);
});

test('exists is true for any present value and false when missing', () => {
  const c = ctx({ last: lastMap({ pisound: { data: { x: 0, y: '', z: false }, at: NOW } }) });
  assert.equal(leafValue('pisound.x', 'exists', undefined, c), true);
  assert.equal(leafValue('pisound.y', 'exists', undefined, c), true);
  assert.equal(leafValue('pisound.z', 'exists', undefined, c), true);
  assert.equal(leafValue('pisound.nope', 'exists', undefined, c), false);
  assert.equal(leafValue('atem.program', 'exists', undefined, c), false);
});

test('matches runs a regex against strings', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { url: 'https://youtu.be/abc123' }, at: NOW } }) });
  assert.equal(leafValue('youtube.url', 'matches', '^https://youtu\\.be/', c), true);
  assert.equal(leafValue('youtube.url', 'matches', '^https://example', c), false);
});

test('matches is false for non-string actuals and non-string patterns', () => {
  const c = ctx({ last: lastMap({ pisound: { data: { level: 5 }, at: NOW } }) });
  assert.equal(leafValue('pisound.level', 'matches', '5', c), false);
  assert.equal(leafValue('pisound.level', 'matches', 5, c), false);
});

test('matches is false for strings longer than 1000 characters', () => {
  const long = 'a'.repeat(1001);
  const c = ctx({ last: lastMap({ transcript: { data: { text: long }, at: NOW } }) });
  assert.equal(leafValue('transcript.text', 'matches', 'a+', c), false);
  const atLimit = ctx({ last: lastMap({ transcript: { data: { text: 'a'.repeat(1000) }, at: NOW } }) });
  assert.equal(leafValue('transcript.text', 'matches', '^a+$', atLimit), true);
});

test('matches is false for an invalid regex and does not throw', () => {
  const c = youtubeOffline();
  assert.equal(leafValue('youtube.state', 'matches', '([unclosed', c), false);
  // Second call hits the cache and must still be false.
  assert.equal(leafValue('youtube.state', 'matches', '([unclosed', c), false);
});

test('matches reuses the compiled regex across calls with the same pattern', () => {
  const c = youtubeOffline();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(leafValue('youtube.state', 'matches', '^off', c), true);
    assert.equal(leafValue('youtube.state', 'matches', '^on', c), false);
  }
});

test('an unvalidated op never fires', () => {
  assert.equal(leafValue('youtube.state', 'bogus', 'offline', youtubeOffline()), 'unknown');
});

// ---------------------------------------------------------------- combinators

test('all: true only when every child is true', () => {
  const c = youtubeOffline();
  const yes = leaf('youtube.state', 'eq', 'offline');
  const no = leaf('youtube.state', 'eq', 'live');
  assert.equal(evaluate({ all: [yes, yes] }, c).value, true);
  assert.equal(evaluate({ all: [yes, no] }, c).value, false);
});

test('any: true when any child is true', () => {
  const c = youtubeOffline();
  const yes = leaf('youtube.state', 'eq', 'offline');
  const no = leaf('youtube.state', 'eq', 'live');
  assert.equal(evaluate({ any: [no, yes] }, c).value, true);
  assert.equal(evaluate({ any: [no, no] }, c).value, false);
});

test('not inverts true and false', () => {
  const c = youtubeOffline();
  assert.equal(evaluate({ not: leaf('youtube.state', 'eq', 'live') }, c).value, true);
  assert.equal(evaluate({ not: leaf('youtube.state', 'eq', 'offline') }, c).value, false);
});

test('nested all, any and not combine correctly', () => {
  const c = ctx({
    last: lastMap({
      youtube: { data: { state: 'offline' }, at: NOW },
      rundown: { data: { phase: 'service' }, at: NOW },
      pisound: { data: { level: 2 }, at: NOW },
    }),
  });
  const tree: Condition = {
    all: [
      leaf('youtube.state', 'eq', 'offline'),
      { not: leaf('rundown.phase', 'eq', 'idle') },
      {
        any: [
          leaf('pisound.level', 'gt', 10),
          { not: { all: [leaf('pisound.level', 'lt', 5), leaf('pisound.level', 'gte', 0)] } },
        ],
      },
    ],
  };
  // youtube offline (T), phase != idle (T), any: level>10 (F) or not(level<5 and >=0) = not(T and T) = F => F
  assert.equal(evaluate(tree, c).value, false);

  const relaxed: Condition = {
    all: [leaf('youtube.state', 'eq', 'offline'), { any: [leaf('pisound.level', 'gt', 10), { not: leaf('pisound.level', 'gt', 3) }] }],
  };
  // any: F or not(F) = T => all T
  assert.equal(evaluate(relaxed, c).value, true);
});

test('leaf trace includes every leaf in evaluation order, including ones a sibling already decided', () => {
  const c = youtubeOffline();
  const tree: Condition = {
    all: [leaf('youtube.state', 'eq', 'live'), leaf('youtube.state', 'eq', 'offline')],
  };
  const result = evaluate(tree, c);
  assert.equal(result.value, false);
  assert.equal(result.leaves.length, 2);
  assert.deepEqual(
    result.leaves.map((l) => [l.expected, l.result]),
    [
      ['live', false],
      ['offline', true],
    ],
  );
});

// ---------------------------------------------------------------- unknown propagation

test('a missing field is unknown for every op except exists', () => {
  const c = ctx();
  for (const op of ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'matches']) {
    assert.equal(leafValue('atem.program', op, 'x', c), 'unknown', op);
  }
  assert.equal(leafValue('atem.program', 'exists', undefined, c), false);
});

test('all: false beats unknown; otherwise unknown beats true', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW } }) });
  const unknownLeaf = leaf('atem.program', 'eq', 1);
  const trueLeaf = leaf('youtube.state', 'eq', 'offline');
  const falseLeaf = leaf('youtube.state', 'eq', 'live');
  assert.equal(evaluate({ all: [falseLeaf, unknownLeaf] }, c).value, false);
  assert.equal(evaluate({ all: [unknownLeaf, falseLeaf] }, c).value, false);
  assert.equal(evaluate({ all: [trueLeaf, unknownLeaf] }, c).value, 'unknown');
  assert.equal(evaluate({ all: [trueLeaf, trueLeaf] }, c).value, true);
});

test('any: true beats unknown; otherwise unknown beats false', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW } }) });
  const unknownLeaf = leaf('atem.program', 'eq', 1);
  const trueLeaf = leaf('youtube.state', 'eq', 'offline');
  const falseLeaf = leaf('youtube.state', 'eq', 'live');
  assert.equal(evaluate({ any: [trueLeaf, unknownLeaf] }, c).value, true);
  assert.equal(evaluate({ any: [unknownLeaf, trueLeaf] }, c).value, true);
  assert.equal(evaluate({ any: [falseLeaf, unknownLeaf] }, c).value, 'unknown');
  assert.equal(evaluate({ any: [falseLeaf, falseLeaf] }, c).value, false);
});

test('not(unknown) is unknown', () => {
  assert.equal(evaluate({ not: leaf('atem.program', 'eq', 1) }, ctx()).value, 'unknown');
});

test('a missing exists leaf is false and so makes all false, while not(exists) is true', () => {
  const c = ctx();
  assert.equal(evaluate({ all: [leaf('atem.program', 'exists')] }, c).value, false);
  assert.equal(evaluate({ not: leaf('atem.program', 'exists') }, c).value, true);
});

test('unknown at the top level stays unknown (callers do not fire on it)', () => {
  const result = evaluate(leaf('atem.program', 'eq', 1), ctx());
  assert.equal(result.value, 'unknown');
  assert.notEqual(result.value, true);
});

test('a malformed node evaluates to unknown, and an empty all/any never fires', () => {
  const c = ctx();
  assert.equal(evaluate({ all: [] } as unknown as Condition, c).value, 'unknown');
  assert.equal(evaluate({ any: [] } as unknown as Condition, c).value, 'unknown');
  assert.equal(evaluate({ nonsense: true } as unknown as Condition, c).value, 'unknown');
  assert.equal(evaluate(null as unknown as Condition, c).value, 'unknown');
});

// ---------------------------------------------------------------- staleness

test('a source older than staleAfterMs is unknown for comparison ops', () => {
  const c = ctx({
    staleAfterMs: 5_000,
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW - 6_000 } }),
  });
  assert.equal(leafValue('youtube.state', 'eq', 'offline', c), 'unknown');
  assert.equal(leafValue('youtube.state', 'ne', 'live', c), 'unknown');
});

test('a stale source is unknown for exists, and exists does not report false', () => {
  const c = ctx({
    staleAfterMs: 5_000,
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW - 6_000 } }),
  });
  assert.equal(leafValue('youtube.state', 'exists', undefined, c), 'unknown');
});

test('staleness boundary: exactly staleAfterMs old is fresh, one millisecond more is stale', () => {
  const fresh = ctx({
    staleAfterMs: 5_000,
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW - 5_000 } }),
  });
  const stale = ctx({
    staleAfterMs: 5_000,
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW - 5_001 } }),
  });
  assert.equal(leafValue('youtube.state', 'eq', 'offline', fresh), true);
  assert.equal(leafValue('youtube.state', 'eq', 'offline', stale), 'unknown');
});

test('without staleAfterMs an old source is never stale', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { state: 'offline' }, at: 0 } }) });
  assert.equal(leafValue('youtube.state', 'eq', 'offline', c), true);
});

test('a stale triggering event is unknown, not silently replaced by the cache', () => {
  const c = ctx({
    staleAfterMs: 5_000,
    event: { type: 'youtube', data: { state: 'offline' }, at: NOW - 60_000 },
    last: lastMap({ youtube: { data: { state: 'live' }, at: NOW } }),
  });
  // The triggering event matches the type, so it is the source; it is stale, so the leaf is unknown.
  assert.equal(leafValue('youtube.state', 'eq', 'offline', c), 'unknown');
});

test('a stale world snapshot is not checked for staleness (world has no timestamp)', () => {
  const c = ctx({ staleAfterMs: 1, world: { rundown: { phase: 'idle' } } });
  assert.equal(leafValue('world.rundown.phase', 'eq', 'idle', c), true);
});

// ---------------------------------------------------------------- field resolution

test('the triggering event is used when its type matches, otherwise the cache', () => {
  const c = ctx({
    event: { type: 'atem', data: { program: 2 }, at: NOW },
    last: lastMap({
      atem: { data: { program: 1 }, at: NOW - 100 },
      youtube: { data: { state: 'live' }, at: NOW - 100 },
    }),
  });
  assert.equal(leafValue('atem.program', 'eq', 2, c), true, 'matching type reads the event');
  assert.equal(leafValue('youtube.state', 'eq', 'live', c), true, 'other type reads the cache');
});

test('last.<type> always reads the cache, even when the triggering event matches', () => {
  const c = ctx({
    event: { type: 'youtube', data: { state: 'offline' }, at: NOW },
    last: lastMap({ youtube: { data: { state: 'live' }, at: NOW - 100 } }),
  });
  assert.equal(leafValue('youtube.state', 'eq', 'offline', c), true);
  assert.equal(leafValue('last.youtube.state', 'eq', 'live', c), true);
});

test('longest known prefix wins: sound.tag is a type, not sound', () => {
  const c = ctx({
    last: lastMap({ 'sound.tag': { data: { kind: 'jingle' }, at: NOW } }),
  });
  const result = evaluate(leaf('sound.tag.kind', 'eq', 'jingle'), c);
  assert.equal(result.value, true);
  assert.equal(result.leaves[0]?.field, 'sound.tag.kind');
});

test('longest known prefix: pivoice-activity is not pivoice followed by -activity', () => {
  const c = ctx({
    last: lastMap({
      pivoice: { data: { x: 1 }, at: NOW },
      'pivoice-activity': { data: { x: 2 }, at: NOW },
    }),
  });
  assert.equal(leafValue('pivoice.x', 'eq', 1, c), true);
  assert.equal(leafValue('pivoice-activity.x', 'eq', 2, c), true);
  assert.equal(leafValue('pivoice-activity.x', 'eq', 1, c), false);
});

test('longest known prefix: sound.music and sound.tag resolve independently', () => {
  const c = ctx({
    last: lastMap({
      'sound.music': { data: { track: 'a' }, at: NOW },
      'sound.tag': { data: { track: 'b' }, at: NOW },
    }),
  });
  assert.equal(leafValue('sound.music.track', 'eq', 'a', c), true);
  assert.equal(leafValue('sound.tag.track', 'eq', 'b', c), true);
});

test('a dotted type with no remaining path compares the whole payload', () => {
  const c = ctx({ last: lastMap({ 'sound.tag': { data: 'jingle', at: NOW } }) });
  assert.equal(leafValue('sound.tag', 'eq', 'jingle', c), true);
});

test('a field whose head is not a known event type resolves to unknown', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW } }) });
  assert.equal(leafValue('nosuchtype.state', 'eq', 'offline', c), 'unknown');
  assert.equal(leafValue('nosuchtype.state', 'exists', undefined, c), false);
  assert.equal(leafValue('last.nosuchtype.state', 'exists', undefined, c), false);
});

test('array index segments read elements; out of range and non-index segments are missing', () => {
  const c = ctx({
    last: lastMap({
      ecosystem: { data: { subjects: [{ x: 'first' }, { x: 'second' }] }, at: NOW },
    }),
  });
  assert.equal(leafValue('ecosystem.subjects.0.x', 'eq', 'first', c), true);
  assert.equal(leafValue('ecosystem.subjects.1.x', 'eq', 'second', c), true);
  assert.equal(leafValue('ecosystem.subjects.2.x', 'exists', undefined, c), false);
  assert.equal(leafValue('ecosystem.subjects.length', 'exists', undefined, c), false);
  assert.equal(leafValue('ecosystem.subjects.01.x', 'exists', undefined, c), false);
});

test('a path that goes through a primitive is missing', () => {
  const c = youtubeOffline();
  assert.equal(leafValue('youtube.state.deeper', 'exists', undefined, c), false);
});

test('empty path segments are missing', () => {
  const c = youtubeOffline();
  assert.equal(leafValue('youtube..state', 'exists', undefined, c), false);
  assert.equal(leafValue('youtube.state.', 'exists', undefined, c), false);
});

test('world.<path> reads ctx.world; a missing world is unknown', () => {
  const withWorld = ctx({ world: { rundown: { phase: 'service' }, speaker: null } });
  assert.equal(leafValue('world.rundown.phase', 'eq', 'service', withWorld), true);
  assert.equal(leafValue('world.speaker', 'eq', null, withWorld), true);
  assert.equal(leafValue('world.rundown.missing', 'eq', 'x', withWorld), 'unknown');
  assert.equal(leafValue('world.rundown.phase', 'eq', 'service', ctx()), 'unknown');
  assert.equal(leafValue('world.rundown.phase', 'exists', undefined, ctx()), false);
});

test('world.* is not confused with an event type', () => {
  const c = ctx({ last: lastMap({ world: { data: { x: 1 }, at: NOW } }), world: { x: 2 } });
  assert.equal(leafValue('world.x', 'eq', 2, c), true);
});

test('reads from the cache return undefined when the type was never seen', () => {
  assert.equal(leafValue('pisound.level', 'eq', 1, ctx()), 'unknown');
  assert.equal(leafValue('last.pisound.level', 'exists', undefined, ctx()), false);
});

// ---------------------------------------------------------------- prototype pollution guard

test('__proto__, constructor and prototype segments are blocked (unknown, even for exists)', () => {
  const c = youtubeOffline();
  for (const field of [
    'youtube.__proto__',
    'youtube.__proto__.polluted',
    'youtube.constructor',
    'youtube.constructor.prototype',
    'youtube.prototype',
    'world.__proto__.x',
    'last.youtube.constructor',
    '__proto__.x',
  ]) {
    assert.equal(leafValue(field, 'exists', undefined, c), 'unknown', field);
    assert.equal(leafValue(field, 'eq', 'anything', c), 'unknown', field);
  }
});

test('inherited Object.prototype properties are not read from data', () => {
  const c = ctx({ last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW } }) });
  assert.equal(leafValue('youtube.toString', 'exists', undefined, c), false);
  assert.equal(leafValue('youtube.hasOwnProperty', 'exists', undefined, c), false);
  assert.equal(leafValue('world.toString', 'exists', undefined, c), false);
});

test('a blocked path never writes to Object.prototype', () => {
  const c = youtubeOffline();
  evaluate({ not: leaf('youtube.__proto__.polluted', 'eq', 'yes') }, c);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

// ---------------------------------------------------------------- leaf trace

test('leaf trace records field, op, expected, actual and result', () => {
  const c = youtubeOffline();
  const tree: Condition = {
    all: [
      leaf('youtube.state', 'in', ['offline', 'error']),
      leaf('youtube.state', 'eq', 'live'),
      leaf('atem.program', 'eq', 1),
      leaf('youtube.state', 'exists'),
    ],
  };
  const result = evaluate(tree, c);
  assert.equal(result.value, false);
  assert.deepEqual(result.leaves, [
    { field: 'youtube.state', op: 'in', expected: ['offline', 'error'], actual: 'offline', result: true },
    { field: 'youtube.state', op: 'eq', expected: 'live', actual: 'offline', result: false },
    { field: 'atem.program', op: 'eq', expected: 1, actual: undefined, result: 'unknown' },
    { field: 'youtube.state', op: 'exists', expected: undefined, actual: 'offline', result: true },
  ]);
});

test('leaf trace shows missing exists as false with no actual', () => {
  const result = evaluate(leaf('atem.program', 'exists'), ctx());
  assert.deepEqual(result.leaves, [
    { field: 'atem.program', op: 'exists', expected: undefined, actual: undefined, result: false },
  ]);
});

test('leaf trace shows stale and blocked leaves as unknown with no actual', () => {
  const c = ctx({
    staleAfterMs: 1_000,
    last: lastMap({ youtube: { data: { state: 'offline' }, at: NOW - 5_000 } }),
  });
  const result = evaluate(
    { all: [leaf('youtube.state', 'eq', 'offline'), leaf('youtube.__proto__', 'eq', 1)] },
    c,
  );
  assert.equal(result.value, 'unknown');
  assert.deepEqual(result.leaves, [
    { field: 'youtube.state', op: 'eq', expected: 'offline', actual: undefined, result: 'unknown' },
    { field: 'youtube.__proto__', op: 'eq', expected: 1, actual: undefined, result: 'unknown' },
  ]);
});

test('leaf trace for a not node includes the inner leaf only once', () => {
  const result = evaluate({ not: leaf('youtube.state', 'eq', 'live') }, youtubeOffline());
  assert.equal(result.value, true);
  assert.equal(result.leaves.length, 1);
  assert.equal(result.leaves[0]?.result, false);
});

test('evaluation is pure: the same inputs give the same output', () => {
  const c = youtubeOffline();
  const tree: Condition = { all: [leaf('youtube.state', 'eq', 'offline'), leaf('atem.program', 'eq', 1)] };
  assert.deepEqual(evaluate(tree, c), evaluate(tree, c));
});
