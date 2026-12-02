import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '../lib/env.mjs';

function collectJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...collectJsFiles(full));
    } else if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
      files.push(full);
    }
  }
  return files;
}

test('all performance JS/MJS scripts pass syntax checks', () => {
  const perfRoot = resolve(REPO_ROOT, 'infra/performance');
  const files = collectJsFiles(perfRoot);
  assert.ok(files.length >= 10);
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

test('k6 scripts avoid Node built-ins and unbounded metric labels', () => {
  const k6Root = resolve(REPO_ROOT, 'infra/performance/k6');
  const files = collectJsFiles(k6Root);
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    assert.equal(
      /from ['"]node:/.test(content),
      false,
      `${file} must not import node:* modules`,
    );
    assert.equal(
      /\b(checkoutId|userId|customerId|productId)\s*:/.test(
        content.slice(0, content.indexOf('handleSummary') === -1 ? content.length : content.indexOf('handleSummary')),
      ) && /\.add\([^)]*(checkoutId|userId|customerId|productId)/.test(content),
      false,
      `${file} must not emit high-cardinality IDs in metric labels`,
    );
  }
});
