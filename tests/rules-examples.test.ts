import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRule } from '../src/rules/schema.js';

// The sample rules ship in docs/examples/rules. Each must pass the same validator the gateway uses at start.
const here = dirname(fileURLToPath(import.meta.url));
const examplesDir = join(here, '..', 'docs', 'examples', 'rules');

// The docs use the placeholder <contact-slug>, which the schema (correctly) rejects as a contact id.
// Substitute a literal slug so the rest of each rule is still checked.
const PLACEHOLDER = '<contact-slug>';
const LITERAL_SLUG = 'contact-slug';

const files = readdirSync(examplesDir).filter((name) => name.endsWith('.json')).sort();

test('the sample rules directory holds three rule files', () => {
  assert.equal(files.length, 3);
});

for (const file of files) {
  test(`sample rule ${file} validates`, () => {
    const raw = readFileSync(join(examplesDir, file), 'utf8');
    const literal = raw.split(PLACEHOLDER).join(LITERAL_SLUG);
    const result = validateRule(JSON.parse(literal));
    assert.equal(result.ok, true, result.ok ? '' : result.errors.join('; '));
    if (!result.ok) return;
    // The file name is the rule id: the loader rejects any mismatch at start.
    assert.equal(`${result.rule.id}.json`, file);
    // Samples ship dry and unarmed: nothing runs until an admin promotes one on purpose.
    assert.equal(result.rule.mode, 'dry');
    assert.equal(result.rule.armed, false);
  });
}
