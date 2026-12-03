import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findViolations } from './check-direction.mjs';

test('flags physical Tailwind utilities, including variants and negatives', () => {
  const found = findViolations(
    'a.tsx',
    '<div className="ml-2 md:pr-4 -left-1 text-right hover:rounded-l-md" />',
  ).map((v) => v.text);
  assert.deepEqual(found, [
    'ml-2',
    'md:pr-4',
    '-left-1',
    'text-right',
    'hover:rounded-l-md',
  ]);
});

test('accepts logical utilities and unrelated words', () => {
  const source =
    '<div className="ms-2 pe-4 start-0 end-1 text-start rounded-s-md border-e" title="right now" />';
  assert.deepEqual(findViolations('a.tsx', source), []);
});

test('flags physical CSS properties but not logical ones', () => {
  const found = findViolations(
    'a.css',
    '.a { margin-left: 1px; inset-inline-start: 0; text-align: right; left: 0; }',
  );
  assert.equal(found.length, 3);
});

test('honours the explicit opt-out marker', () => {
  assert.deepEqual(
    findViolations(
      'a.tsx',
      'style={{ left: x }} // direction-ok: value-driven',
    ),
    [],
  );
});
