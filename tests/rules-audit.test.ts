import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, AUDIT_FILE, sanitizeForAudit } from '../src/rules/audit.js';
import type { RuleAuditEntry } from '../src/rules/engine.js';

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'rules-audit-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function entry(n: number, ruleId = 'rule-a', kind: RuleAuditEntry['kind'] = 'fired', detail: Record<string, unknown> = {}): RuleAuditEntry {
  return { at: new Date(Date.UTC(2026, 11, 20, 5, 0, n)).toISOString(), ruleId, kind, detail: { n, ...detail } };
}

function makeLogger() {
  const errors: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  return {
    errors,
    info() {},
    warn() {},
    error: (obj: Record<string, unknown>, msg: string) => void errors.push({ obj, msg }),
  };
}

test('appends JSON lines and reads them newest first, filtered by rule and kind', () => {
  withDir((dir) => {
    const log = new AuditLog(dir);
    log.append(entry(1, 'rule-a', 'fired'));
    log.append(entry(2, 'rule-b', 'suppressed'));
    log.append(entry(3, 'rule-a', 'recovered'));
    const lines = readFileSync(join(dir, AUDIT_FILE), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.deepEqual(log.read().map((e) => e.detail['n']), [3, 2, 1]);
    assert.deepEqual(log.read(10, { ruleId: 'rule-a' }).map((e) => e.detail['n']), [3, 1]);
    assert.deepEqual(log.read(10, { kind: 'suppressed' }).map((e) => e.detail['n']), [2]);
    assert.deepEqual(log.read(2).map((e) => e.detail['n']), [3, 2]);
  });
});

test('rotates by size: current file plus .1 .2 .3, the oldest dropped, newest first across files', () => {
  withDir((dir) => {
    const log = new AuditLog(dir, { maxBytes: 400, keep: 3 });
    for (let n = 1; n <= 30; n += 1) log.append(entry(n, 'rule-a', 'fired', { pad: 'x'.repeat(40) }));

    assert.ok(existsSync(join(dir, AUDIT_FILE)));
    for (const suffix of ['.1', '.2', '.3']) assert.ok(existsSync(join(dir, `${AUDIT_FILE}${suffix}`)), `${suffix} exists`);
    assert.equal(existsSync(join(dir, `${AUDIT_FILE}.4`)), false);
    for (const suffix of ['', '.1', '.2', '.3']) {
      const path = join(dir, `${AUDIT_FILE}${suffix}`);
      assert.ok(readFileSync(path).length <= 400, `${path} stays within the size limit`);
    }

    const newestFirst = log.read(1000).map((e) => e.detail['n'] as number);
    assert.equal(newestFirst[0], 30);
    assert.deepEqual(newestFirst, [...newestFirst].sort((a, b) => b - a));
    assert.ok(!newestFirst.includes(1), 'the oldest entries were rotated out');
  });
});

test('redacts secrets in strings and never writes transcript or caption text', () => {
  withDir((dir) => {
    const log = new AuditLog(dir);
    log.append(
      entry(1, 'rule-a', 'action', {
        error: 'push failed: https://user:hunter2@example.test/hook?token=abc123 password=hunter2',
        text: 'juha said the secret sermon words',
        transcript: 'full transcript body',
        caption: 'a caption',
        nested: { transcript: 'more speech', note: 'ok', captions: ['line one'] },
        items: [{ text: 'listed speech', keep: 'yes' }],
      }),
    );
    const raw = readFileSync(join(dir, AUDIT_FILE), 'utf8');
    for (const secret of ['hunter2', 'abc123', 'user:', 'secret sermon', 'full transcript', 'a caption', 'more speech', 'line one', 'listed speech']) {
      assert.equal(raw.includes(secret), false, `audit file must not contain ${secret}`);
    }
    assert.match(raw, /\[redacted\]/);
    const [saved] = log.read(1);
    assert.deepEqual(saved?.detail['nested'], { note: 'ok' });
    assert.equal(saved?.detail['text'], undefined);
    assert.deepEqual((saved?.detail['items'] as Array<Record<string, unknown>>)[0], { keep: 'yes' });
  });
});

test('sanitizeForAudit keeps non-string values and drops undefined fields', () => {
  assert.deepEqual(sanitizeForAudit({ n: 2, ok: true, none: null, gone: undefined, s: 'a' }), { n: 2, ok: true, none: null, s: 'a' });
});

test('a corrupt or truncated line is skipped by read', () => {
  withDir((dir) => {
    const log = new AuditLog(dir);
    log.append(entry(1));
    appendFileSync(join(dir, AUDIT_FILE), '{"at":"2026-12-20T05:00:0\n');
    appendFileSync(join(dir, AUDIT_FILE), '[1,2,3]\n');
    appendFileSync(join(dir, AUDIT_FILE), '{"ruleId":"no-kind-or-time"}\n\n');
    log.append(entry(2));
    assert.deepEqual(log.read(10).map((e) => e.detail['n']), [2, 1]);
  });
});

test('a failed write never throws and is logged', () => {
  withDir((dir) => {
    // A regular file where the directory should be: the audit log cannot be created at all.
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const logger = makeLogger();
    const log = new AuditLog(blocker, { logger });
    assert.doesNotThrow(() => log.append(entry(1)));
    assert.ok(logger.errors.length >= 2, 'constructor and append both logged');
    assert.deepEqual(log.read(10), []);
  });
});

test('sink() is an onAudit adapter that appends to the log', () => {
  withDir((dir) => {
    const log = new AuditLog(dir);
    const onAudit = log.sink();
    onAudit(entry(7, 'rule-z', 'tripped', { reason: 'rate-cap' }));
    assert.deepEqual(log.read(1, { kind: 'tripped' }).map((e) => [e.ruleId, e.detail['reason']]), [['rule-z', 'rate-cap']]);
  });
});
