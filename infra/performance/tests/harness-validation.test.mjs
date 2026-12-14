import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '../lib/env.mjs';

const REQUIRED_WORKLOAD_SCENARIOS = [
  'smoke.js',
  'rate-limit-policy.js',
  'public-browse.js',
  'catalog-search.js',
  'authenticated-reads.js',
  'cart-and-quote.js',
  'single-store-checkout.js',
  'multi-store-checkout.js',
  'full-purchase.js',
  'idempotency-replay.js',
  'flash-sale.js',
  'duplicate-provider-events.js',
  'checkout-expiration-burst.js',
  'mixed-commerce.js',
  'spike-commerce.js',
];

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
  assert.ok(files.length >= 25);
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
});

test('all required workload scripts exist and export k6 options', () => {
  const scenariosDir = resolve(REPO_ROOT, 'infra/performance/k6/scenarios');
  for (const file of REQUIRED_WORKLOAD_SCENARIOS) {
    const full = join(scenariosDir, file);
    assert.equal(existsSync(full), true, `Missing workload script ${file}`);
    const content = readFileSync(full, 'utf8');
    assert.match(content, /export const options\s*=/);
    assert.match(content, /export const handleSummary\s*=/);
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
    const bodyBeforeSummary =
      content.indexOf('handleSummary') === -1
        ? content
        : content.slice(0, content.indexOf('handleSummary'));
    assert.equal(
      /\b(checkoutId|userId|customerId|productId)\s*:/.test(bodyBeforeSummary) &&
        /\.add\([^)]*(checkoutId|userId|customerId|productId)/.test(content),
      false,
      `${file} must not emit high-cardinality IDs in metric labels`,
    );
  }
});
