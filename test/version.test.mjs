import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the newest CHANGELOG section is Unreleased or this version', () => {
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const first = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split('\n').find((l) => l.startsWith('## '));
  assert.ok(first === '## Unreleased' || first === `## ${version}`, first);
});
