import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { APPS, syncBrandAssets } from './sync-brand-assets.mjs';

const repo = resolve(import.meta.dirname, '..');

test('every application serves a byte-identical copy of the canonical logo', () => {
  const root = mkdtempSync(join(tmpdir(), 'orderflow-brand-'));
  mkdirSync(join(root, 'packages/ui'), { recursive: true });
  cpSync(join(repo, 'packages/ui/assets'), join(root, 'packages/ui/assets'), {
    recursive: true,
  });
  const files = syncBrandAssets(root);
  assert.ok(files.includes('logo.png'));
  const canonical = readFileSync(join(repo, 'packages/ui/assets/logo.png'));
  for (const app of APPS) {
    assert.deepEqual(
      readFileSync(join(root, 'apps', app, 'public/brand/logo.png')),
      canonical,
      app,
    );
  }
});
